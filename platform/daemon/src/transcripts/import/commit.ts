import { admitImportSource, userVisibility } from "@signet/core-binding";
import { compartmentForWrite } from "@signet/core-binding";
import { readScopeSql, readVisibilitySchema } from "../../recall/scope/read-scope";
import { createHash } from "node:crypto";
import { dbOwnerQuery, ownerStatement } from "../../db/owner/runtime";
import { z } from "zod";
import { detachHookUploadSessionBatchInTx, purgeHookUploadSessionBatchInTx } from "../capture/owner";

import { auditAuthoredWriteInTx, type WriteAuthor } from "../../auth/audit-owner";
import { prepareTypedStatement, type WriteDb } from "../../db/owner/accessor";
import type { DbOwnerTranscriptBulkCommit } from "../../db/owner/protocol";
import { admitSessionTranscriptInDb, filterTranscriptMessagesInDb } from "../store/session-transcripts";
import { isTranscriptReadDb } from "../store/transcript-reader";
import { planTurnSnapshot } from "../store/turn-row-merge";
import {
	beginTurnStage,
	cleanTurnRows,
	deleteTurnRows,
	isUnpublished,
	publishTurnStage,
	readTurnHead,
	readTurnKeys,
	readTurnParts,
	stageTurnBatch,
	turnDeleteBudget,
	type Plan,
	type Stage,
	type StoredPart,
	type TurnKey,
	type TurnScope,
} from "../store/turn-rows";
import { LABEL } from "../store/turn-parts";
import type { TranscriptTurn } from "../store/jsonl";
import {
	canonicalTranscriptIdentity,
	externalIdentityFingerprint,
	type SignetExportRecord,
	TRANSCRIPT_IMPORT_LIMITS,
} from "./adapter";

export interface CompletedTranscriptEvidence {
	readonly author: WriteAuthor;
	readonly recordId: string;
	readonly sourceId: string;
	readonly sourceRecordId: string;
	readonly agentId: string;
	readonly harness: string;
	readonly project: string | null;
	readonly sessionKey: string;
	readonly capturedAt: string;
	readonly messages: readonly {
		readonly role: "user" | "assistant" | "system" | "tool" | "unknown";
		readonly content: string;
	}[];
	readonly contentHash: string;
	readonly sourceMetaJson: string | null;
	readonly sourcePath: string | null;
}

export interface CompletedTranscriptCommit extends CompletedTranscriptEvidence {
	readonly externalIdentity: string;
	readonly originalSessionKey?: string;
	readonly canonicalId: string;
	readonly canonicalKey: string;
}

export type TranscriptCommitOutcome =
	| "imported"
	| "duplicate"
	| "conversation_identity_conflict"
	| "session_transcript_deleted";
export interface TranscriptCommitResult {
	readonly outcome: TranscriptCommitOutcome;
	readonly canonicalId: string;
	readonly sessionKey: string;
}
export function commitTranscriptImportBatchInTx(
	db: WriteDb,
	input: DbOwnerTranscriptBulkCommit,
	staged?: ReadonlyMap<string, StagedImport>,
): TranscriptCommitResult[] {
	if (
		input.commits.length > TRANSCRIPT_IMPORT_LIMITS.maxRecordsPerBatch ||
		(input.commits.length === 0 && !input.inventory) ||
		(input.inventory?.records.length ?? 0) > TRANSCRIPT_IMPORT_LIMITS.maxRecordsPerBatch
	)
		throw new RangeError("invalid transcript commit batch");
	if (
		transcriptCommitBatchBytes(input.commits) >
		(input.commits.length === 1
			? TRANSCRIPT_IMPORT_LIMITS.maxRecordBytes
			: TRANSCRIPT_IMPORT_LIMITS.maxCanonicalBatchBytes)
	)
		throw new RangeError("canonical_batch_too_large");
	if (
		!input.agentId ||
		!input.sourceId ||
		input.commits.some((item) => item.agentId !== input.agentId || item.sourceId !== input.sourceId)
	)
		throw new Error("transcript commit provenance does not match owner request");
	const lease = db
		.prepare(
			"SELECT author_user_id,author_credential,labels_json FROM source_import_jobs WHERE id = ? AND agent_id = ? AND generation = ? AND lease_token = ? AND state IN ('running','inventorying') AND control_request IS NULL",
		)
		.get(input.jobId, input.agentId, input.generation, input.leaseToken);
	if (lease == null) throw new Error("stale import lease");
	const author = input.author;
	if (lease.author_user_id !== author.userId || lease.author_credential !== author.credential)
		throw new Error("Transcript import author does not match its durable input");
	if (author?.userId) {
		const user = prepareTypedStatement<{ status: string }>(db, "SELECT status FROM users WHERE id = ?").get(
			author.userId,
		);
		if (user?.status !== "active") throw new Error("Transcript import author is inactive");
	}
	admitImportSource(db, {
		agentId: input.agentId,
		sourceId: input.sourceId,
		labels: z.string().nullable().parse(lease.labels_json),
		authorUserId: author.userId,
	});
	const inventory = input.inventory;
	if (inventory) {
		const file = db
			.prepare(
				"SELECT 1 FROM source_import_files WHERE id = ? AND job_id = ? AND agent_id = ? AND source_id = ? AND storage_state = 'sealed' AND checkpoint_byte_offset = ?",
			)
			.get(inventory.fileId, input.jobId, input.agentId, input.sourceId, inventory.previousByteOffset);
		if (!file || inventory.checkpoint.byteOffset < inventory.previousByteOffset)
			throw new Error("stale inventory checkpoint");
		for (const row of inventory.records) {
			if (
				row.byteOffset < inventory.previousByteOffset ||
				row.byteOffset + row.byteLength > inventory.checkpoint.byteOffset
			)
				throw new Error("invalid inventory record range");
			db.prepare(
				"INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status,rejection_code) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
			).run(
				`${input.jobId}:${inventory.fileId}:${row.ordinal}`,
				input.jobId,
				inventory.fileId,
				input.sourceId,
				input.agentId,
				row.ordinal,
				row.lineNumber,
				row.byteOffset,
				row.byteLength,
				row.rawHash,
				row.status,
				row.rejectionCode ?? null,
			);
			if (row.status === "rejected")
				db.prepare(
					"INSERT INTO source_import_record_attempts (agent_id,job_id,file_id,record_id,generation,outcome,error_code,source_id) VALUES (?,?,?,?,?,'rejected',?,?)",
				).run(
					input.agentId,
					input.jobId,
					inventory.fileId,
					`${input.jobId}:${inventory.fileId}:${row.ordinal}`,
					input.generation,
					row.rejectionCode ?? null,
					input.sourceId,
				);
		}
		const pending = inventory.records.filter((row) => row.status === "pending").length;
		db.prepare(
			"UPDATE source_import_jobs SET total = total + ?, pending = pending + ?, rejected = rejected + ? WHERE id = ? AND agent_id = ?",
		).run(inventory.records.length, pending, inventory.records.length - pending, input.jobId, input.agentId);
	}
	const results: TranscriptCommitResult[] = [];
	for (const item of input.commits) {
		const row = db
			.prepare(
				"SELECT status, canonical_id, canonical_key FROM source_import_records WHERE id = ? AND job_id = ? AND agent_id = ? AND source_id = ?",
			)
			.get(item.sourceRecordId, input.jobId, input.agentId, input.sourceId) as
			| { status: string; canonical_id: string; canonical_key: string }
			| undefined;
		if (!row) throw new Error("import record scope denied");
		if (row.status === "imported" || row.status === "duplicate") {
			results.push({ outcome: row.status, canonicalId: row.canonical_id, sessionKey: row.canonical_key });
			continue;
		}
		if (row.status !== "pending") throw new Error("import record is not pending");
		const result = commitCompletedTranscriptBatchInTx(db, [{ ...item, author }], staged)[0];
		if (!result) throw new Error("missing transcript commit outcome");
		const rejected =
			result.outcome === "conversation_identity_conflict" || result.outcome === "session_transcript_deleted";
		db.prepare(
			"UPDATE source_import_records SET status = ?, canonical_id = ?, canonical_key = ?, external_identity = ?, conversation_fingerprint = ?, rejection_code = ?, attempt_count = attempt_count + 1, updated_at = datetime('now') WHERE id = ? AND job_id = ? AND agent_id = ?",
		).run(
			rejected ? "rejected" : result.outcome,
			result.canonicalId,
			result.sessionKey,
			item.externalIdentity,
			item.contentHash,
			rejected ? result.outcome : null,
			item.sourceRecordId,
			input.jobId,
			input.agentId,
		);
		db.prepare(
			"INSERT INTO source_import_record_attempts (agent_id,job_id,file_id,record_id,generation,outcome,error_code,source_id) SELECT agent_id,job_id,file_id,id,?,?,?,source_id FROM source_import_records WHERE id = ? AND job_id = ? AND agent_id = ?",
		).run(
			input.generation,
			result.outcome,
			rejected ? result.outcome : null,
			item.sourceRecordId,
			input.jobId,
			input.agentId,
		);
		db.prepare(
			"UPDATE source_import_jobs SET pending = MAX(0,pending - 1), imported = imported + ?, duplicate = duplicate + ?, rejected = rejected + ? WHERE id = ? AND agent_id = ?",
		).run(
			result.outcome === "imported" ? 1 : 0,
			result.outcome === "duplicate" ? 1 : 0,
			rejected ? 1 : 0,
			input.jobId,
			input.agentId,
		);
		results.push(result);
	}
	if (inventory) {
		db.prepare(
			"UPDATE source_import_files SET checkpoint_byte_offset = ?, checkpoint_ordinal = ?, checkpoint_line_number = ?, record_count = record_count + ?, malformed_count = malformed_count + ?, state = ?, reserved_bytes = CASE WHEN ? THEN 0 ELSE reserved_bytes END, updated_at = datetime('now') WHERE id = ? AND job_id = ? AND agent_id = ?",
		).run(
			inventory.checkpoint.byteOffset,
			inventory.checkpoint.ordinal,
			inventory.checkpoint.lineNumber,
			inventory.records.length,
			inventory.records.filter((row) => row.status === "rejected").length,
			inventory.complete ? "completed" : "inventorying",
			inventory.complete ? 1 : 0,
			inventory.fileId,
			input.jobId,
			input.agentId,
		);
	}
	return results;
}

export async function commitTranscriptImportOwned(
	input: DbOwnerTranscriptBulkCommit,
	transact: <T>(operation: (db: WriteDb) => T) => T | Promise<T>,
): Promise<TranscriptCommitResult[]> {
	const staged = new Map<string, StagedImport>();
	for (;;) {
		try {
			return await transact((db) => commitTranscriptImportBatchInTx(db, input, staged));
		} catch (error) {
			if (!(error instanceof ImportTurnStageRequired) || staged.has(error.commit.sourceRecordId)) throw error;
			if (input.inventory) {
				await transact((db) => commitTranscriptImportBatchInTx(db, { ...input, commits: [] }));
				input = { ...input, inventory: undefined };
			}
			if (input.commits.length > 1) {
				const results: TranscriptCommitResult[] = [];
				for (const item of input.commits)
					results.push(...(await commitTranscriptImportOwned({ ...input, commits: [item] }, transact)));
				return results;
			}
			const {
				commit,
				turns: { scope, revision, plan },
			} = error;
			const write = <T>(operation: (db: import("../store/turn-rows").TurnDb) => T) =>
				transact((db) => {
					if (!isTranscriptReadDb(db)) throw new Error("Transcript import requires an owner transaction");
					return operation(db);
				});
			const stage = await transact((db) => {
				insertSessionTranscriptIfMissing(db, commit, "hidden");
				const item = input.commits[0];
				if (!item) throw new Error("Missing staged transcript import record");
				db.prepare(`INSERT INTO transcript_import_conversations
					(agent_id,external_identity,canonical_key,conversation_fingerprint,canonical_id,owner_source_id,owner_record_id,state,content_hash,harness,timestamp,compartment_id)
					SELECT ?,?,?,?,?,?,?,'committing',?,?,?,? WHERE NOT EXISTS (
						SELECT 1 FROM transcript_import_conversations WHERE agent_id=? AND canonical_key=?
					)`).run(
					commit.agentId,
					commit.externalIdentity,
					commit.canonicalKey,
					item.contentHash,
					commit.canonicalId,
					commit.sourceId,
					commit.sourceRecordId,
					commit.contentHash,
					commit.harness,
					commit.capturedAt,
					compartmentForWrite(db, { agentId: commit.agentId, sourceId: commit.sourceId }),
					commit.agentId,
					commit.canonicalKey,
				);
				db.prepare(
					"UPDATE source_import_records SET canonical_key=? WHERE id=? AND job_id=? AND agent_id=? AND source_id=? AND status='pending'",
				).run(commit.canonicalKey, commit.sourceRecordId, input.jobId, commit.agentId, commit.sourceId);
				if (!isTranscriptReadDb(db)) throw new Error("Transcript import requires an owner transaction");
				return beginTurnStage(db, scope, revision);
			});
			while (await write((db) => cleanTurnRows(db, scope, stage))) {
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			for (const [index, batch] of plan.batches.entries()) {
				await write((db) => stageTurnBatch(db, scope, stage, batch, index, commit.capturedAt));
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			staged.set(commit.sourceRecordId, { scope, revision, plan, stage });
		}
	}
}

export function redactSessionTranscriptUploadBatchInTx(db: WriteDb, agentId: string, sessionKey: string): number {
	const record = prepareTypedStatement<{
		id: string;
		file_id: string;
		job_id: string;
		byte_offset: number;
		byte_length: number;
		redacted_bytes: number;
		status: string;
	}>(
		db,
		"SELECT id,file_id,job_id,byte_offset,byte_length,redacted_bytes,status FROM source_import_records WHERE agent_id = ? AND canonical_key = ? AND redacted_bytes < byte_length LIMIT 1",
	).get(agentId, sessionKey);
	if (!record) return 0;
	const position = record.byte_offset + record.redacted_bytes;
	const chunk = prepareTypedStatement<{ content: Uint8Array; generation: number; byte_offset: number }>(
		db,
		"SELECT content,generation,byte_offset FROM source_import_chunks WHERE agent_id = ? AND file_id = ? AND byte_offset <= ? AND byte_offset + length(content) > ? ORDER BY generation DESC LIMIT 1",
	).get(agentId, record.file_id, position, position);
	if (!chunk) {
		const file = db
			.prepare("SELECT storage_state FROM source_import_files WHERE agent_id = ? AND id = ?")
			.get(agentId, record.file_id);
		if (file?.storage_state !== "purged") throw new Error("Transcript upload cleanup requires retained chunk bytes");
		db.prepare("UPDATE source_import_records SET redacted_bytes = byte_length WHERE agent_id = ? AND id = ?").run(
			agentId,
			record.id,
		);
		return -1;
	}
	const content = new Uint8Array(chunk.content);
	const start = position - chunk.byte_offset;
	const end = Math.min(content.length, record.byte_offset + record.byte_length - chunk.byte_offset);
	for (let index = start; index < end; index++) if (content[index] !== 10 && content[index] !== 13) content[index] = 32;
	db.prepare(
		"UPDATE source_import_chunks SET content = ?, checksum = ? WHERE agent_id = ? AND file_id = ? AND generation = ? AND byte_offset = ?",
	).run(content, checksum(content), agentId, record.file_id, chunk.generation, chunk.byte_offset);
	const complete = record.redacted_bytes + end - start >= record.byte_length;
	db.prepare(
		"UPDATE source_import_records SET redacted_bytes = redacted_bytes + ?, status = CASE WHEN ? THEN 'rejected' ELSE status END, rejection_code = CASE WHEN ? THEN 'session_transcript_deleted' ELSE rejection_code END WHERE agent_id = ? AND id = ?",
	).run(end - start, complete, complete, agentId, record.id);
	db.prepare(
		"UPDATE source_import_files SET content_hash = NULL, upload_digest = 'redacted' WHERE agent_id = ? AND id = ?",
	).run(agentId, record.file_id);
	if (complete && record.status !== "rejected")
		db.prepare(
			"UPDATE source_import_jobs SET imported = MAX(0,imported - ?), duplicate = MAX(0,duplicate - ?), pending = MAX(0,pending - ?), rejected = rejected + 1 WHERE agent_id = ? AND id = ?",
		).run(
			Number(record.status === "imported"),
			Number(record.status === "duplicate"),
			Number(record.status === "pending"),
			agentId,
			record.job_id,
		);
	return end - start;
}

function checksum(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

const fixed = (fields: readonly string[]) => fields.map((field) => `${field.length}:${field}`).join("|");

export function buildCompletedTranscriptCommit(
	record: SignetExportRecord,
	input: {
		readonly author: WriteAuthor;
		readonly agentId: string;
		readonly sourceId: string;
		readonly sourceRecordId: string;
		readonly sourceMetaJson?: string | null;
		readonly sourcePath?: string | null;
	},
): CompletedTranscriptCommit {
	const identity = canonicalTranscriptIdentity(record);
	const externalIdentity = externalIdentityFingerprint(record);
	const canonicalKey = `import:${checksum(Buffer.from(fixed([input.agentId, input.sourceId, externalIdentity])))}`;
	const recordId = createHash("sha256")
		.update(fixed([input.agentId, input.sourceId, input.sourceRecordId, record.harness, identity.contentHash]))
		.digest("hex");
	return {
		author: input.author,
		recordId,
		sourceId: input.sourceId,
		sourceRecordId: input.sourceRecordId,
		agentId: input.agentId,
		harness: record.harness,
		project: record.project,
		sessionKey: canonicalKey,
		originalSessionKey: record.session_key,
		capturedAt: record.timestamp,
		messages: record.messages,
		contentHash: identity.contentHash,
		sourceMetaJson: input.sourceMetaJson ?? null,
		sourcePath: input.sourcePath ?? null,
		externalIdentity,
		canonicalId: canonicalKey,
		canonicalKey,
	};
}
export function serializeCompletedTranscriptMessages(messages: CompletedTranscriptEvidence["messages"]): string {
	return JSON.stringify(messages);
}

export function canonicalTranscriptLine(commit: CompletedTranscriptCommit): string {
	return `${JSON.stringify({
		id: commit.recordId,
		session_id: commit.canonicalId,
		session_key: commit.canonicalKey,
		agent_id: commit.agentId,
		harness: commit.harness,
		project: commit.project,
		captured_at: commit.capturedAt,
		source_id: commit.sourceId,
		source_record_id: commit.sourceRecordId,
		content_hash: commit.contentHash,
		source_path: commit.sourcePath,
		source_meta_json:
			commit.sourceMetaJson ?? (commit.sourcePath === null ? null : JSON.stringify({ managedPath: commit.sourcePath })),
		messages: commit.messages,
	})}\n`;
}
export function transcriptCommitBatchBytes(commits: readonly CompletedTranscriptCommit[]): number {
	return Buffer.byteLength(JSON.stringify(commits), "utf8");
}
type ImportTurnPlan = { scope: TurnScope; revision: number; plan: Plan };
type StagedImport = ImportTurnPlan & { stage: Stage };

class ImportTurnStageRequired extends Error {
	constructor(
		readonly commit: CompletedTranscriptCommit,
		readonly turns: ImportTurnPlan,
	) {
		super("Transcript import requires staged publication");
	}
}

function writeImportedTurns(db: WriteDb, commit: CompletedTranscriptCommit, staged?: StagedImport): void {
	if (!isTranscriptReadDb(db)) throw new Error("Transcript import requires the DB owner's transaction");
	const at = commit.capturedAt;
	if (staged) {
		publishTurnStage(db, staged.scope, staged.stage, staged.plan, at);
		return;
	}
	const scope = {
		agentId: commit.agentId,
		sessionKey: commit.canonicalKey,
		compartmentId: compartmentForWrite(db, {
			agentId: commit.agentId,
			sessionKey: commit.canonicalKey,
			sourceId: commit.sourceId,
		}),
	};
	const head = readTurnHead(db, scope);
	if (!head || head.turn_storage === 0) throw new Error("Transcript import row scope changed");
	const revision = head.turn_revision;
	const keys: TurnKey[] = [];
	while (head.turn_storage === 1) {
		const next = readTurnKeys(db, scope, revision, keys.at(-1)?.position ?? null);
		if (!next.length) break;
		keys.push(...next);
	}
	const turns = commit.messages.map(({ role, content }): TranscriptTurn => {
		if (role === "user" || role === "assistant") return { role, content };
		const label = role === "system" ? "System: " : role === "tool" ? "Tool: " : "";
		return { role: "unknown", content: label + content };
	});
	const text = turns.map(({ role, content }) => LABEL[role] + content).join("\n");
	let plan = planTurnSnapshot(keys, head.content_bytes, text, undefined, turns);
	if (plan === "read-text") {
		const parts: StoredPart[] = [];
		for (;;) {
			const next = readTurnParts(db, scope, revision, parts.at(-1) ?? null);
			if (!next.length) break;
			parts.push(...next);
		}
		plan = planTurnSnapshot(keys, head.content_bytes, text, { text: "", parts }, turns);
		if (plan === "read-text") throw new Error("Transcript import plan is incomplete");
	}
	if (!plan.batches.length) return;
	if (plan.batches.length > 1 || head.turn_staging !== null || head.turn_canceled !== 0)
		throw new ImportTurnStageRequired(commit, { scope, revision, plan });
	const stage = beginTurnStage(db, scope, revision);
	if (cleanTurnRows(db, scope, stage)) throw new ImportTurnStageRequired(commit, { scope, revision, plan });
	const batch = plan.batches[0];
	if (!batch) throw new Error("Missing import turn batch");
	stageTurnBatch(db, scope, stage, batch, 0, at);
	publishTurnStage(db, scope, stage, plan, at);
}

function insertSessionTranscriptIfMissing(
	db: WriteDb,
	commit: CompletedTranscriptCommit,
	head: "published" | "hidden" = "published",
): void {
	const existing = db
		.prepare("SELECT 1 FROM session_transcripts WHERE session_key = ? AND agent_id = ? LIMIT 1")
		.get(commit.canonicalKey, commit.agentId);
	if (existing) return;
	const columns = db.prepare("PRAGMA table_info(session_transcripts)").all() as Array<{ name: string }>;
	const names = new Set(columns.map((column) => column.name));
	const content = names.has("turn_storage") ? "" : serializeCompletedTranscriptMessages(commit.messages);
	const insertColumns = ["session_key", "content", "harness", "project", "agent_id", "created_at"];
	const values: unknown[] = [
		commit.canonicalKey,
		content,
		commit.harness,
		commit.project,
		commit.agentId,
		commit.capturedAt,
	];
	if (names.has("turn_storage")) {
		insertColumns.push("turn_storage");
		values.push(head === "hidden" ? 2 : 1);
	}
	if (names.has("compartment_id")) {
		insertColumns.push("compartment_id");
		values.push(
			compartmentForWrite(db, { agentId: commit.agentId, sessionKey: commit.canonicalKey, sourceId: commit.sourceId }),
		);
	}
	if (commit.author) {
		if (!names.has("speaker_user_id")) throw new Error("Transcript author schema is missing");
		insertColumns.push("speaker_user_id");
		values.push(commit.author.userId);
	}
	if (names.has("updated_at")) {
		insertColumns.push("updated_at");
		values.push(commit.capturedAt);
	}
	if (names.has("content_hash")) {
		insertColumns.push("content_hash");
		values.push(commit.contentHash);
	}
	if (names.has("source_id")) {
		insertColumns.push("source_id");
		values.push(commit.sourceId);
	}
	if (names.has("source_record_id")) {
		insertColumns.push("source_record_id");
		values.push(commit.sourceRecordId);
	}
	if (names.has("source_meta_json")) {
		insertColumns.push("source_meta_json");
		values.push(commit.sourceMetaJson);
	}
	db.prepare(
		`INSERT INTO session_transcripts (${insertColumns.join(",")}) VALUES (${insertColumns.map(() => "?").join(",")})`,
	).run(...values);
}

function updateSessionTranscriptOwnership(db: WriteDb, commit: CompletedTranscriptCommit, staged?: StagedImport): void {
	const columns = db.prepare("PRAGMA table_info(session_transcripts)").all() as Array<{ name: string }>;
	const names = new Set(columns.map((column) => column.name));
	const updates: string[] = [];
	const values: unknown[] = [];
	const add = (name: string, value: unknown): void => {
		if (!names.has(name)) return;
		updates.push(`${name} = ?`);
		values.push(value);
	};
	const row = names.has("turn_storage")
		? prepareTypedStatement<{ turn_storage: number; turn_revision: number }>(
				db,
				"SELECT turn_storage,turn_revision FROM session_transcripts WHERE agent_id=? AND session_key=?",
			).get(commit.agentId, commit.canonicalKey)
		: undefined;
	if (row?.turn_storage === 2 && !isUnpublished(row)) throw new Error("Transcript import target is being deleted");
	const stored = row !== undefined && row.turn_storage !== 0;
	if (stored) writeImportedTurns(db, commit, staged);
	else add("content", serializeCompletedTranscriptMessages(commit.messages));
	add("harness", commit.harness);
	add("project", commit.project);
	add("updated_at", commit.capturedAt);
	add("completed_at", commit.capturedAt);
	if (!stored) add("content_hash", commit.contentHash);
	add("source_id", commit.sourceId);
	if (names.has("compartment_id"))
		add(
			"compartment_id",
			compartmentForWrite(db, { agentId: commit.agentId, sessionKey: commit.canonicalKey, sourceId: commit.sourceId }),
		);
	add("source_record_id", commit.sourceRecordId);
	add("source_meta_json", commit.sourceMetaJson);
	if (commit.author && names.has("speaker_user_id")) {
		updates.push("speaker_user_id = COALESCE(speaker_user_id, ?)");
		values.push(commit.author.userId);
	}
	if (!updates.length) return;
	values.push(commit.canonicalKey, commit.agentId);
	db.prepare(`UPDATE session_transcripts SET ${updates.join(", ")} WHERE session_key = ? AND agent_id = ?`).run(
		...values,
	);
}
export function commitCompletedTranscriptBatchInTx(
	db: WriteDb,
	commits: readonly CompletedTranscriptCommit[],
	staged?: ReadonlyMap<string, StagedImport>,
): TranscriptCommitResult[] {
	if (commits.length === 0 || commits.length > TRANSCRIPT_IMPORT_LIMITS.maxRecordsPerBatch)
		throw new RangeError("invalid transcript commit batch");
	if (
		transcriptCommitBatchBytes(commits) >
		(commits.length === 1 ? TRANSCRIPT_IMPORT_LIMITS.maxRecordBytes : TRANSCRIPT_IMPORT_LIMITS.maxCanonicalBatchBytes)
	)
		throw new RangeError("canonical_batch_too_large");
	const results: TranscriptCommitResult[] = [];
	for (const input of commits) {
		const schema = db
			.prepare("SELECT 1 FROM pragma_table_info('transcript_import_conversations') WHERE name='compartment_id'")
			.get();
		const compartment = schema ? compartmentForWrite(db, { agentId: input.agentId, sourceId: input.sourceId }) : null;
		const read = schema
			? readScopeSql(
					"r",
					{
						reach: { kind: "own", agentId: input.agentId },
						projects: null,
						...readVisibilitySchema.parse(
							input.author.userId === null ? { compartments: "all" } : userVisibility(db, input.author.userId),
						),
					},
					{ visibility: null, memory: null, session: "canonical_key", source: "owner_source_id" },
				)
			: { sql: "", args: [] };
		const identity = schema
			? db
					.prepare(
						`SELECT canonical_id,canonical_key FROM transcript_import_conversations r WHERE agent_id=? AND external_identity=? AND compartment_id IS ?${read.sql} ORDER BY created_at,canonical_key LIMIT 1`,
					)
					.get(input.agentId, input.externalIdentity, compartment, ...read.args)
			: undefined;
		const opaque = input.canonicalKey;
		const original = schema
			? {
					...input,
					canonicalId: identity ? z.string().parse(identity.canonical_id) : opaque,
					canonicalKey: identity ? z.string().parse(identity.canonical_key) : opaque,
				}
			: input;
		const serialize = (messages: CompletedTranscriptCommit["messages"]): string =>
			messages
				.map((message) =>
					message.role === "user"
						? `User: ${message.content}`
						: message.role === "assistant"
							? `Assistant: ${message.content}`
							: message.content,
				)
				.join("\n");
		const full = serialize(original.messages);
		let messages = original.messages;
		let admitted = true;
		for (const sessionKey of new Set([original.canonicalKey, original.originalSessionKey ?? original.sessionKey])) {
			if (!admitSessionTranscriptInDb(db, { agentId: original.agentId, sessionKey, capturedAt: original.capturedAt })) {
				admitted = false;
				break;
			}
			messages = filterTranscriptMessagesInDb(db, { agentId: original.agentId, sessionKey }, messages);
		}
		const transcript = serialize(messages);
		if (!admitted || !transcript.trim()) {
			results.push({
				outcome: "session_transcript_deleted",
				canonicalId: original.canonicalId,
				sessionKey: original.canonicalKey,
			});
			continue;
		}
		const commit =
			transcript === full
				? original
				: {
						...original,
						messages,
						contentHash: checksum(Buffer.from(transcript)),
					};
		const existing = prepareTypedStatement<{
			conversation_fingerprint: string;
			canonical_id: string;
			canonical_key: string;
			state: string;
			owner_source_id: string | null;
		}>(
			db,
			`SELECT conversation_fingerprint, canonical_id, canonical_key, state, owner_source_id FROM transcript_import_conversations r WHERE agent_id = ? AND external_identity = ?${schema ? " AND compartment_id IS ?" : ""}${read.sql}${schema ? " ORDER BY created_at,canonical_key" : ""} LIMIT 1`,
		).get(commit.agentId, commit.externalIdentity, ...(schema ? [compartment] : []), ...read.args);
		const same = existing?.conversation_fingerprint === original.contentHash;
		if (existing && !same && existing.owner_source_id !== commit.sourceId) {
			results.push({
				outcome: "conversation_identity_conflict",
				canonicalId: existing.canonical_id,
				sessionKey: existing.canonical_key,
			});
			continue;
		}
		if (existing?.state === "committed" && same) {
			results.push({ outcome: "duplicate", canonicalId: existing.canonical_id, sessionKey: existing.canonical_key });
			continue;
		}
		insertSessionTranscriptIfMissing(db, commit);
		updateSessionTranscriptOwnership(db, commit, staged?.get(commit.sourceRecordId));
		auditAuthoredWriteInTx(db, commit.author, "transcript.imported", "session", commit.canonicalKey, commit.agentId);
		if (existing) {
			db.prepare(
				"UPDATE transcript_import_conversations SET owner_source_id = ?, owner_record_id = ?, state = 'committed', content_hash = ?, conversation_fingerprint = ?, harness = ?, timestamp = ?, updated_at = datetime('now') WHERE agent_id = ? AND canonical_key = ?",
			).run(
				commit.sourceId,
				commit.sourceRecordId,
				commit.contentHash,
				original.contentHash,
				commit.harness,
				commit.capturedAt,
				commit.agentId,
				commit.canonicalKey,
			);
			results.push({ outcome: "imported", canonicalId: existing.canonical_id, sessionKey: existing.canonical_key });
			continue;
		}
		db.prepare(`INSERT INTO transcript_import_conversations
			(agent_id, external_identity, canonical_key, conversation_fingerprint, canonical_id, owner_source_id, owner_record_id, state, content_hash, harness, timestamp${schema ? ",compartment_id" : ""})
			VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?${schema ? ",?" : ""})`).run(
			commit.agentId,
			commit.externalIdentity,
			commit.canonicalKey,
			original.contentHash,
			commit.canonicalId,
			commit.sourceId,
			commit.sourceRecordId,
			commit.contentHash,
			commit.harness,
			commit.capturedAt,
			...(schema ? [compartment] : []),
		);
		results.push({ outcome: "imported", canonicalId: commit.canonicalId, sessionKey: commit.canonicalKey });
	}
	return results;
}

function transcriptImportConversationsRemain(db: WriteDb, agentId: string | undefined, sourceId: string): boolean {
	return Boolean(
		db
			.prepare(
				`SELECT 1 FROM transcript_import_conversations WHERE ${agentId === undefined ? "" : "agent_id = ? AND "}owner_source_id = ? AND state != 'removed' LIMIT 1`,
			)
			.get(...(agentId === undefined ? [sourceId] : [agentId, sourceId])),
	);
}

export function transcriptImportSourceRemains(db: WriteDb, agentId: string | undefined, sourceId: string): boolean {
	return (
		transcriptImportConversationsRemain(db, agentId, sourceId) ||
		Boolean(
			db
				.prepare(
					`SELECT 1 FROM source_import_files WHERE source_id = ? ${agentId === undefined ? "" : "AND agent_id = ?"} LIMIT 1`,
				)
				.get(sourceId, ...(agentId === undefined ? [] : [agentId])),
		)
	);
}

export function purgeTranscriptImportSourceInTx(db: WriteDb, agentId: string | undefined, sourceId: string): number {
	const active = db
		.prepare(
			`SELECT 1 FROM source_import_jobs j WHERE state NOT IN ('completed','completed_with_rejections','cancelled') ${agentId === undefined ? "" : "AND agent_id = ?"} AND EXISTS (SELECT 1 FROM source_import_files f WHERE f.job_id = j.id AND f.agent_id = j.agent_id AND f.source_id = ?) LIMIT 1`,
		)
		.get(...(agentId === undefined ? [] : [agentId]), sourceId);
	if (active) throw new Error("source purge requires cancelled import leases");
	const raw = db
		.prepare(
			`SELECT 1 FROM source_import_chunks c JOIN source_import_files f ON f.id = c.file_id AND f.agent_id = c.agent_id WHERE f.source_id = ? ${agentId === undefined ? "" : "AND f.agent_id = ?"} LIMIT 1`,
		)
		.get(sourceId, ...(agentId === undefined ? [] : [agentId]));
	if (raw) throw new Error("source purge requires completed raw-byte cleanup");
	let changed = 0;
	const conversations =
		agentId !== undefined
			? (db
					.prepare(
						"SELECT agent_id, external_identity, canonical_key FROM transcript_import_conversations WHERE agent_id = ? AND owner_source_id = ? AND state != 'removed' LIMIT 25",
					)
					.all(agentId, sourceId) as Array<{ agent_id: string; external_identity: string; canonical_key: string }>)
			: (db
					.prepare(
						"SELECT agent_id, external_identity, canonical_key FROM transcript_import_conversations WHERE owner_source_id = ? AND state != 'removed' LIMIT 25",
					)
					.all(sourceId) as Array<{ agent_id: string; external_identity: string; canonical_key: string }>);
	const partitioned = db
		.prepare("SELECT 1 FROM pragma_table_info('transcript_import_conversations') WHERE name='compartment_id'")
		.get();
	const budget = turnDeleteBudget();
	for (const conversation of conversations) {
		const owned = prepareTypedStatement<{ turn_storage: number; compartment_id: number | null }>(
			db,
			"SELECT turn_storage,compartment_id FROM session_transcripts WHERE agent_id = ? AND session_key = ? AND source_id = ?",
		).get(conversation.agent_id, conversation.canonical_key, sourceId);
		const replacement =
			owned?.turn_storage === 2
				? undefined
				: (db
						.prepare(
							`SELECT id, source_id FROM source_import_records WHERE agent_id = ? AND external_identity = ? ${partitioned ? "AND canonical_key = ?" : ""} AND source_id != ? AND status IN ('imported','duplicate') ORDER BY CASE status WHEN 'imported' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`,
						)
						.get(
							conversation.agent_id,
							conversation.external_identity,
							...(partitioned ? [conversation.canonical_key] : []),
							sourceId,
						) as { id: string; source_id: string } | undefined);
		if (replacement) {
			changed += Number(
				db
					.prepare(
						"UPDATE transcript_import_conversations SET owner_source_id = ?, owner_record_id = ?, state = 'committed', updated_at = datetime('now') WHERE agent_id = ? AND canonical_key = ?",
					)
					.run(replacement.source_id, replacement.id, conversation.agent_id, conversation.canonical_key).changes > 0,
			);
			updateSessionTranscriptSource(
				db,
				conversation.canonical_key,
				conversation.agent_id,
				replacement.source_id,
				replacement.id,
			);
		} else {
			if (owned) {
				const detached = detachHookUploadSessionBatchInTx(db, conversation.agent_id, conversation.canonical_key);
				changed += detached.removed;
				if (detached.pending) continue;
				if (owned.turn_storage === 0) {
					changed += prepareTypedStatement<{ session_key: string }>(
						db,
						"DELETE FROM session_transcripts WHERE agent_id = ? AND session_key = ? AND source_id = ? RETURNING session_key",
					).all(conversation.agent_id, conversation.canonical_key, sourceId).length;
				} else {
					if (!isTranscriptReadDb(db))
						throw new Error("Transcript source deletion requires the DB owner's transaction");
					if (
						deleteTurnRows(
							db,
							{
								agentId: conversation.agent_id,
								sessionKey: conversation.canonical_key,
								compartmentId: owned.compartment_id,
							},
							budget,
						)
					)
						return changed;
					changed++;
				}
			}
			const purged = purgeHookUploadSessionBatchInTx(db, conversation.agent_id, conversation.canonical_key);
			changed += purged.removed;
			if (purged.pending) continue;
			changed += Number(
				db
					.prepare(
						"UPDATE transcript_import_conversations SET state = 'removed', updated_at = datetime('now') WHERE agent_id = ? AND canonical_key = ?",
					)
					.run(conversation.agent_id, conversation.canonical_key).changes > 0,
			);
		}
	}
	const scoped = agentId === undefined ? [sourceId] : [agentId, sourceId];
	const predicate = agentId === undefined ? "source_id = ?" : "agent_id = ? AND source_id = ?";
	if (transcriptImportConversationsRemain(db, agentId, sourceId)) return changed;
	changed += db
		.prepare(
			`DELETE FROM source_import_records WHERE id IN (SELECT id FROM source_import_records WHERE ${predicate} LIMIT 25)`,
		)
		.run(...scoped).changes;
	const records = db.prepare(`SELECT 1 FROM source_import_records WHERE ${predicate} LIMIT 1`).get(...scoped);
	if (!records)
		changed += db
			.prepare(
				`DELETE FROM source_import_files WHERE id IN (SELECT id FROM source_import_files WHERE ${predicate} LIMIT 25)`,
			)
			.run(...scoped).changes;
	return changed;
}

function updateSessionTranscriptSource(
	db: WriteDb,
	sessionKey: string,
	agentId: string,
	sourceId: string,
	sourceRecordId: string,
): void {
	const columns = db.prepare("PRAGMA table_info(session_transcripts)").all() as Array<{ name: string }>;
	const names = new Set(columns.map((column) => column.name));
	const updates: string[] = [];
	const values: unknown[] = [];
	if (names.has("source_id")) {
		updates.push("source_id = ?");
		values.push(sourceId);
		if (names.has("compartment_id")) {
			updates.push("compartment_id = ?");
			values.push(compartmentForWrite(db, { agentId, sessionKey, sourceId }));
		}
	}
	if (names.has("source_record_id")) {
		updates.push("source_record_id = ?");
		values.push(sourceRecordId);
	}
	if (names.has("updated_at")) updates.push("updated_at = datetime('now')");
	if (!updates.length) return;
	values.push(agentId, sessionKey);
	db.prepare(`UPDATE session_transcripts SET ${updates.join(", ")} WHERE agent_id = ? AND session_key = ?`).run(
		...values,
	);
}
export async function nextTranscriptImportAgent(after: string): Promise<string | undefined> {
	const read = async (cursor: string) =>
		z
			.object({ agent_id: z.string() })
			.nullable()
			.optional()
			.parse(
				await dbOwnerQuery(
					ownerStatement(
						"SELECT agent_id FROM source_import_jobs WHERE agent_id>? AND (state IN ('queued','running','inventorying','cancelling') OR cleanup_state='pending' OR retry_requested=1) ORDER BY agent_id LIMIT 1",
						[cursor],
						"get",
					),
					{ operation: "sources.import.next-agent", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 1 },
				),
			);
	const next = (await read(after)) ?? (await read(""));
	return next?.agent_id;
}
