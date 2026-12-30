import { createHash, randomUUID } from "node:crypto";
import { prepareTypedStatement } from "../../db/owner/accessor";
import { sessionKeyForms } from "../../sessions/end-state";
import type { TranscriptTurn } from "./jsonl";
import {
	BATCH_BYTES,
	BATCH_ROWS,
	encodeTurn,
	LABEL,
	liveTurnAction,
	type LiveTurnTail,
	normalizeTurn,
	PART_BYTES,
	STAGE_ROWS,
	TRANSCRIPT_BYTES,
	type TurnPart,
	turnParts,
} from "./turn-parts";
import { positionsBetween } from "./turn-positions";

export type TurnDb = Parameters<typeof prepareTypedStatement>[0] & {
	transaction<T>(fn: () => T): () => T;
};
export type TurnScope = { agentId: string; sessionKey: string; compartmentId: number | null };
export type TurnKey = { position: Uint8Array; digest: string };
export type PartKey = { position: Uint8Array; part: number };
type Cursor = PartKey & { offset: number };
export type StoredPart = PartKey & { bytes: number };
export type ReadPart = StoredPart & { role: TranscriptTurn["role"]; capturedAt: string | null };
type PartSize = ReadPart & { id: number };
type Head = {
	turn_storage: number;
	turn_revision: number;
	turn_canceled: number;
	turn_staging: string | null;
	turn_count: number;
	content_bytes: number;
	content_hash: string | null;
};
export type PlanHead = { count: number; bytes: number; change: string; rebuilt?: boolean };
export type Plan = PlanHead & { batches: readonly Batch[] };
export type PlanSummary = PlanHead & { batchCount: number };
export type Batch = { retire: readonly PartKey[]; insert: readonly TurnPart[] };
export type Stage = { revision: number; token: string };
export type TurnCleanupCursor = { agentId: string; sessionKey: string };
const HIDDEN_PAGE_ROWS = 512;
const INDEXED_ROWS = 100;
export const HIDDEN_DELETE = {
	rows: 8192,
	bytes: 64 * BATCH_BYTES,
	ms: 100,
	stepRows: INDEXED_ROWS,
	stepBytes: 4 * BATCH_BYTES,
};
type PartBudget = { rows: number; bytes: number };
export type TurnDeleteBudget = PartBudget & { until: number | null };
export const turnDeleteBudget = (): TurnDeleteBudget => ({
	rows: HIDDEN_DELETE.rows,
	bytes: HIDDEN_DELETE.bytes,
	until: null,
});
const stageProgress = (value: string | null) => Number(value?.split(":")[1]);
const KEY = "agent_id=? AND session_key=?";
const SCOPE = `${KEY} AND compartment_id IS ?`;
export function visibleTurnSql(part: string, revision: string, canceled: string): string {
	return `${part}revision<=${revision} AND ${part}revision<>${canceled} AND (${part}retired IS NULL OR ${part}retired>${revision} OR ${part}retired=${canceled})`;
}
const VISIBLE = visibleTurnSql("", "?", "?");

export class StaleTranscriptWrite extends Error {}

export class TurnStageRequired extends RangeError {
	constructor() {
		super("Transcript turns require staging");
	}
}

function key(scope: TurnScope): [string, string] {
	return [scope.agentId, scope.sessionKey];
}

function args(scope: TurnScope): [string, string, number | null] {
	return [...key(scope), scope.compartmentId];
}

function visible(head: Head) {
	return [head.turn_revision, head.turn_canceled, head.turn_revision, head.turn_canceled];
}

export function readTurnHead(db: TurnDb, scope: TurnScope) {
	return (
		prepareTypedStatement<Head>(
			db,
			`SELECT turn_storage,turn_revision,turn_canceled,turn_staging,turn_count,content_bytes,content_hash FROM session_transcripts WHERE ${SCOPE}`,
		).get(...args(scope)) ?? undefined
	);
}

export function isUnpublished(head: Pick<Head, "turn_storage" | "turn_revision">) {
	return head.turn_storage === 2 && head.turn_revision === 0;
}

function requireHead(db: TurnDb, scope: TurnScope, revision: number, token?: string) {
	const head = readTurnHead(db, scope);
	if (
		!head ||
		(head.turn_storage !== 1 && (token === undefined || !isUnpublished(head))) ||
		head.turn_revision !== revision ||
		(token !== undefined && head.turn_staging?.split(":")[0] !== token)
	)
		throw new StaleTranscriptWrite("Transcript revision or staging token changed");
	return head;
}

function readCleanupHead(db: TurnDb, scope: TurnScope) {
	const head = readTurnHead(db, scope);
	if (!head && db.prepare(`SELECT 1 FROM session_transcripts WHERE ${KEY}`).get(...key(scope)))
		throw new StaleTranscriptWrite("Transcript cleanup scope changed");
	return head;
}

export function readTurnKeys(db: TurnDb, scope: TurnScope, revision: number, after: Uint8Array | null) {
	return db.transaction(() => {
		const head = requireHead(db, scope, revision);
		return prepareTypedStatement<TurnKey>(
			db,
			`SELECT position,lower(hex(turn_hash)) AS digest FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_keys WHERE ${KEY} AND part=0 AND ${VISIBLE}${after ? " AND position>?" : ""} ORDER BY position LIMIT ${STAGE_ROWS}`,
		).all(...key(scope), ...visible(head), ...(after ? [after] : []));
	})();
}

function partSizes(
	db: TurnDb,
	scope: TurnScope,
	head: Head,
	reverse: boolean,
	cursor?: PartKey,
	position?: Uint8Array,
	inclusive = false,
	limit = STAGE_ROWS,
) {
	const op = `${reverse ? "<" : ">"}${inclusive ? "=" : ""}`;
	const sort = reverse ? "DESC" : "ASC";
	return prepareTypedStatement<PartSize>(
		db,
		`SELECT id,position,part,octet_length(content) AS bytes,role,captured_at AS capturedAt FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${KEY} AND ${VISIBLE}${position ? " AND position=?" : ""}${cursor ? ` AND (position,part) ${op} (?,?)` : ""} ORDER BY position ${sort},part ${sort} LIMIT ${limit}`,
	).all(
		...key(scope),
		...visible(head),
		...(position ? [position] : []),
		...(cursor ? [cursor.position, cursor.part] : []),
	);
}

export function readTurnParts(db: TurnDb, scope: TurnScope, revision: number, after: PartKey | null) {
	return db.transaction(() => partSizes(db, scope, requireHead(db, scope, revision), false, after ?? undefined))();
}

export function readPage(
	db: TurnDb,
	scope: TurnScope,
	head: Head,
	reverse: boolean,
	bytes: number,
	cursor: Cursor | null,
	position?: Uint8Array,
	limit = STAGE_ROWS,
) {
	const bindings = [...key(scope), ...visible(head)];
	const rows = partSizes(db, scope, head, reverse, cursor ?? undefined, position, true, limit);
	const first =
		position ??
		prepareTypedStatement<PartKey>(
			db,
			`SELECT position,part FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${KEY} AND ${VISIBLE} ORDER BY position,part LIMIT 1`,
		).get(...bindings)?.position;
	const pieces: [number, number, number][] = [];
	let next: Cursor | null = null;
	for (const row of rows) {
		const minimum = Number(row.part === 0 && first !== undefined && Buffer.compare(row.position, first) === 0);
		const same = cursor?.part === row.part && Buffer.compare(cursor.position, row.position) === 0;
		const offset = same ? cursor.offset : reverse ? row.bytes : minimum;
		const take = Math.min(bytes, reverse ? offset - minimum : row.bytes - offset);
		if (take > 0) pieces.push([row.id, (reverse ? offset - take : offset) + 1, take]);
		bytes -= take;
		next = { position: row.position, part: row.part, offset: offset + (reverse ? -take : take) };
		if (!bytes) break;
	}
	const slices: Uint8Array[] = [];
	if (pieces.length)
		for (const { idx, content } of prepareTypedStatement<{ idx: number; content: Uint8Array }>(
			db,
			`SELECT p.key AS idx,substr(CAST(t.content AS BLOB),json_extract(p.value,'$[1]'),json_extract(p.value,'$[2]')) AS content FROM json_each(?) p CROSS JOIN session_transcript_turns t ON t.id=json_extract(p.value,'$[0]')`,
		).all(JSON.stringify(pieces)))
			slices[idx] = content;
	return {
		bytes: Buffer.concat(reverse ? slices.reverse() : slices),
		cursor: !bytes || rows.length === limit ? next : null,
	};
}

export function readTranscriptPage(
	db: TurnDb,
	scope: TurnScope,
	revision: number,
	direction: "forward" | "backward",
	bytes: number,
	cursor: Cursor | null,
	position?: Uint8Array,
) {
	if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > BATCH_BYTES)
		throw new RangeError("Invalid transcript page size");
	return db.transaction(() =>
		readPage(db, scope, requireHead(db, scope, revision), direction === "backward", bytes, cursor, position),
	)();
}

export function seekTranscriptByte(db: TurnDb, scope: TurnScope, revision: number, offset: number, after?: PartKey) {
	return db.transaction(() => {
		const head = requireHead(db, scope, revision);
		if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid transcript byte offset");
		if (offset >= head.content_bytes) return { kind: "end" } as const;
		const parts = partSizes(db, scope, head, false, after);
		let skip = Number(!after);
		for (const { position, part, bytes } of parts) {
			if (offset < bytes - skip) return { kind: "found", cursor: { position, part, offset: offset + skip } } as const;
			offset -= bytes - skip;
			skip = 0;
		}
		const last = parts.at(-1);
		return last && parts.length === STAGE_ROWS
			? ({ kind: "more", after: last, remaining: offset } as const)
			: ({ kind: "end" } as const);
	})();
}

const INSERT_ROWS = 64;

export function insertTurnParts(
	db: TurnDb,
	scope: TurnScope,
	revision: number,
	parts: readonly TurnPart[],
	at: string | null,
) {
	for (let start = 0; start < parts.length; ) {
		const count = parts.length - start >= INSERT_ROWS ? INSERT_ROWS : 1;
		const rows = parts.slice(start, start + count);
		start += count;
		db.prepare(
			`INSERT INTO session_transcript_turns(agent_id,session_key,revision,position,part,role,captured_at,turn_hash,content) VALUES ${rows.map(() => "(?1,?2,?3,?,?,?,?,?,?)").join(",")}`,
		).run(
			...key(scope),
			revision,
			...rows.flatMap((row) => [
				row.position,
				row.part,
				row.role,
				row.capturedAt ?? at,
				row.part === 0 ? Buffer.from(row.digest, "hex") : null,
				row.content,
			]),
		);
	}
}

function advance(
	db: TurnDb,
	scope: TurnScope,
	head: Head,
	revision: number,
	count: number,
	bytes: number,
	change: string,
	at: string,
	canceled = 0,
	completedAt?: string | null,
) {
	const hash = createHash("sha256")
		.update(head.content_hash ?? "")
		.update("\0")
		.update(change)
		.digest("hex");
	db.prepare(
		`UPDATE session_transcripts SET turn_storage=1,turn_revision=?,turn_staging=NULL,turn_canceled=?,turn_count=?,content_bytes=?,content_hash=?,updated_at=?,completed_at=CASE WHEN ? THEN COALESCE(completed_at,?) END WHERE ${SCOPE}`,
	).run(
		revision,
		canceled,
		count,
		bytes,
		hash,
		at,
		Number(completedAt !== undefined),
		completedAt ?? null,
		...args(scope),
	);
}

export type TurnStageLease = { id: string; lifecycleToken: string };

export function beginTurnStage(db: TurnDb, scope: TurnScope, revision: number, lease?: TurnStageLease): Stage {
	return db.transaction(() => {
		const head = readTurnHead(db, scope);
		if (!head || !isUnpublished(head)) requireHead(db, scope, revision);
		const token = lease === undefined ? randomUUID() : `${lease.id}.${lease.lifecycleToken}.${randomUUID()}`;
		db.prepare(`UPDATE session_transcripts SET turn_staging=? WHERE ${SCOPE}`).run(`${token}:-1`, ...args(scope));
		return { revision, token };
	})();
}

export function cleanParts(
	db: TurnDb,
	scope: TurnScope,
	index: "position" | "retired" | "revision",
	condition: string,
	values: readonly number[],
	reset = false,
	budget: PartBudget = { rows: BATCH_ROWS, bytes: BATCH_BYTES },
) {
	const rows = prepareTypedStatement<{ id: number; bytes: number }>(
		db,
		`SELECT id,octet_length(content) AS bytes FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_${index} WHERE ${KEY} AND ${condition} LIMIT ?`,
	).all(...key(scope), ...values, budget.rows);
	const ids: number[] = [];
	for (const row of rows) {
		if (row.bytes > budget.bytes) break;
		budget.bytes -= row.bytes;
		budget.rows--;
		ids.push(row.id);
	}
	if (!ids.length) return false;
	const change = db.prepare(
		`${reset ? "UPDATE session_transcript_turns SET retired=NULL" : "DELETE FROM session_transcript_turns"} WHERE id IN (SELECT value FROM json_each(?))`,
	);
	for (let start = 0; start < ids.length; start += INDEXED_ROWS)
		change.run(JSON.stringify(ids.slice(start, start + INDEXED_ROWS)));
	return true;
}

export function cleanTurnRows(db: TurnDb, scope: TurnScope, stage?: Stage): boolean {
	return db.transaction(() => {
		const head = stage ? requireHead(db, scope, stage.revision, stage.token) : readCleanupHead(db, scope);
		if (
			!head ||
			(stage ? stageProgress(head.turn_staging) !== -1 : head.turn_storage !== 1 || head.turn_staging !== null)
		)
			return false;
		const { turn_revision: rev, turn_canceled: canceled } = head;
		const budget = { rows: STAGE_ROWS, bytes: BATCH_BYTES };
		if (
			cleanParts(db, scope, "revision", "revision>?", [rev], false, budget) ||
			cleanParts(db, scope, "retired", "retired>?", [rev], true, budget) ||
			(canceled !== 0 &&
				(cleanParts(db, scope, "revision", "revision=?", [canceled], false, budget) ||
					cleanParts(db, scope, "retired", "retired=?", [canceled], true, budget))) ||
			cleanParts(db, scope, "retired", "retired<=? AND retired<>?", [rev, canceled], false, budget)
		)
			return true;
		if (canceled || stage)
			db.prepare(`UPDATE session_transcripts SET turn_canceled=0,turn_staging=? WHERE ${SCOPE}`).run(
				stage ? `${stage.token}:0` : null,
				...args(scope),
			);
		return false;
	})();
}

export function cleanTurnRowsBatch(
	db: TurnDb,
	after: TurnCleanupCursor | null,
	open: readonly TurnCleanupCursor[] = [],
): { done: boolean; next: TurnCleanupCursor | null } {
	return db.transaction(() => {
		const heads = prepareTypedStatement<TurnScope & Pick<Head, "turn_storage" | "turn_revision" | "turn_staging">>(
			db,
			`SELECT agent_id AS agentId,session_key AS sessionKey,compartment_id AS compartmentId,turn_storage,turn_revision,turn_staging FROM session_transcripts ${after ? "WHERE (agent_id,session_key)>(?,?)" : ""} ORDER BY agent_id,session_key LIMIT ${BATCH_ROWS}`,
		).all(...(after ? [after.agentId, after.sessionKey] : []));
		let next = after;
		const budget = turnDeleteBudget();
		for (const head of heads) {
			const { agentId, sessionKey } = head;
			const writing = open.some((session) => session.agentId === agentId && session.sessionKey === sessionKey);
			if (head.turn_storage === 0 && !writing && cleanParts(db, head, "position", "role IS NOT NULL", []))
				return { done: false, next };
			const unpublished = isUnpublished(head);
			if (
				head.turn_storage === 2 &&
				!unpublished &&
				!db
					.prepare(
						`SELECT 1 FROM session_transcript_deletions WHERE agent_id=?1 AND session_key IN (?2,?3) AND phase<>'complete'
				 UNION ALL SELECT 1 FROM transcript_import_conversations WHERE agent_id=?1 AND canonical_key IN (?2,?3) AND state<>'removed' LIMIT 1`,
					)
					.get(agentId, ...sessionKeyForms(sessionKey))
			) {
				if (deleteTurnRows(db, head, budget)) return { done: false, next };
			}
			if (head.turn_storage === 1 || unpublished) {
				let active = writing;
				if (!active && head.turn_staging !== null) {
					const [id, lease] = head.turn_staging.split(".");
					active =
						!!id &&
						!!lease &&
						Boolean(
							db
								.prepare(
									`SELECT 1 FROM transcript_capture_jobs WHERE id=? AND ${KEY} AND lifecycle_token=? AND status='processing'`,
								)
								.get(id, ...key(head), lease),
						);
					if (!active) db.prepare(`UPDATE session_transcripts SET turn_staging=NULL WHERE ${SCOPE}`).run(...args(head));
				}
				if (!active && (unpublished ? deleteTurnRows(db, head, budget) : cleanTurnRows(db, head)))
					return { done: false, next };
			}
			next = { agentId, sessionKey };
		}
		return heads.length === BATCH_ROWS ? { done: false, next } : { done: true, next: null };
	})();
}

export function stageTurnBatch(db: TurnDb, scope: TurnScope, stage: Stage, batch: Batch, index: number, at: string) {
	db.transaction(() => {
		const head = requireHead(db, scope, stage.revision, stage.token);
		if (index < 0 || stageProgress(head.turn_staging) !== index)
			throw new StaleTranscriptWrite("Unexpected stage batch");
		if (batch.insert.length + batch.retire.length > STAGE_ROWS)
			throw new RangeError("Transcript batch exceeds row budget");
		let bytes = 0;
		for (const { content } of batch.insert) {
			const size = Buffer.byteLength(content);
			if (size > PART_BYTES || (bytes += size) > BATCH_BYTES)
				throw new RangeError("Transcript batch exceeds byte budget");
		}
		const revision = stage.revision + 1;
		const retire = prepareTypedStatement<{ bytes: number }>(
			db,
			`UPDATE session_transcript_turns INDEXED BY idx_session_transcript_turns_position SET retired=? WHERE ${KEY} AND position=? AND part=? AND ${VISIBLE} RETURNING octet_length(content) AS bytes`,
		);
		for (const { position, part } of batch.retire) {
			const row = retire.get(revision, ...key(scope), position, part, ...visible(head));
			if (row && (bytes += row.bytes) > BATCH_BYTES) throw new RangeError("Transcript batch exceeds byte budget");
		}
		insertTurnParts(db, scope, revision, batch.insert, at);
		db.prepare(`UPDATE session_transcripts SET turn_staging=? WHERE ${SCOPE}`).run(
			`${stage.token}:${index + 1}`,
			...args(scope),
		);
	})();
}

export function publishTurnStage(
	db: TurnDb,
	scope: TurnScope,
	stage: Stage,
	plan: Plan | PlanSummary,
	at: string,
	completedAt?: string | null,
) {
	db.transaction(() => {
		const head = requireHead(db, scope, stage.revision, stage.token);
		const batchCount = "batches" in plan ? plan.batches.length : plan.batchCount;
		if (stageProgress(head.turn_staging) !== batchCount)
			throw new StaleTranscriptWrite("Transcript staging is incomplete");
		if (batchCount)
			advance(db, scope, head, stage.revision + 1, plan.count, plan.bytes, plan.change, at, 0, completedAt);
		else
			db.prepare(
				`UPDATE session_transcripts SET turn_staging=NULL,completed_at=COALESCE(completed_at,?) WHERE ${SCOPE}`,
			).run(completedAt ?? null, ...args(scope));
	})();
}

function tailKey(db: TurnDb, scope: TurnScope, head: Head) {
	return prepareTypedStatement<TurnKey & { role: TranscriptTurn["role"]; capturedAt: string | null }>(
		db,
		`SELECT position,role,captured_at AS capturedAt,lower(hex(turn_hash)) AS digest FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_keys WHERE ${KEY} AND part=0 AND ${VISIBLE} ORDER BY position DESC LIMIT 1`,
	).get(...key(scope), ...visible(head));
}

export function readTurnTail(db: TurnDb, scope: TurnScope, revision: number, afterPart = -1, materialize = true) {
	if (!Number.isSafeInteger(afterPart) || afterPart < -1) throw new RangeError("Invalid tail part cursor");
	return db.transaction(() => {
		const head = requireHead(db, scope, revision);
		const tail = tailKey(db, scope, head);
		if (!tail) return undefined;
		if (!materialize) return { key: tail, parts: [], body: "", afterPart: null };
		const limit = BATCH_BYTES / PART_BYTES;
		const rows = prepareTypedStatement<{ part: number; content: string }>(
			db,
			`SELECT part,content FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${KEY} AND position=? AND part>? AND ${VISIBLE} ORDER BY part LIMIT ${limit}`,
		).all(...key(scope), tail.position, afterPart, ...visible(head));
		return {
			key: tail,
			parts: rows.map(({ part, content }) => ({ position: tail.position, part, bytes: Buffer.byteLength(content) })),
			body: rows
				.map(({ part, content }) => (part === 0 ? content.slice(1 + LABEL[tail.role].length) : content))
				.join(""),
			afterPart: rows.length === limit ? (rows.at(-1)?.part ?? null) : null,
		};
	})();
}

export function appendTranscriptTurn(
	db: TurnDb,
	scope: TurnScope,
	revision: number,
	raw: TranscriptTurn | readonly TranscriptTurn[],
	at: string,
	exact = false,
	capturedAt = at,
) {
	return db.transaction(() => {
		const head = requireHead(db, scope, revision);
		const requireBudget = (rows: number, bytes: number) => {
			if (rows > BATCH_ROWS || bytes > BATCH_BYTES) throw new TurnStageRequired();
		};
		const turns = "role" in raw ? [raw] : raw;
		let inputBytes = 0;
		const encoded = turns.map((rawTurn) => {
			const turn = normalizeTurn(rawTurn);
			inputBytes += 1 + LABEL[turn.role].length + Buffer.byteLength(turn.content);
			requireBudget(turns.length, inputBytes);
			return { turn, next: encodeTurn(turn) };
		});
		requireBudget(
			encoded.reduce((n, { next }) => n + next.parts.length, 0),
			inputBytes,
		);
		const tail = tailKey(db, scope, head);
		let previous: LiveTurnTail | undefined = tail;
		let storedPage: ReturnType<typeof readPage> | undefined;
		let retired: PartSize[] = [];
		const pending: ReturnType<typeof encodeTurn>[] = [];
		for (const { turn, next } of encoded) {
			if (
				tail &&
				previous === tail &&
				!exact &&
				turn.role === "assistant" &&
				tail.role === turn.role &&
				tail.digest !== next.digest
			) {
				storedPage ??= readPage(db, scope, head, false, BATCH_BYTES, null, tail.position);
				previous = { ...tail, content: storedPage.bytes.toString().slice(LABEL.assistant.length) };
			}
			const action = liveTurnAction(turn, next.digest, previous, exact ? capturedAt : undefined);
			if (action === "nothing") continue;
			if (action === "replace") {
				if (pending.length) pending.pop();
				else if (tail && storedPage) {
					if (storedPage.cursor) throw new TurnStageRequired();
					retired = partSizes(db, scope, head, false, undefined, tail.position);
				}
			}
			pending.push(next);
			previous = { ...turn, digest: next.digest, capturedAt: null };
		}
		if (!pending.length) return false;
		const oldBytes = retired.reduce((n, part) => n + part.bytes, 0);
		const newBytes = pending.reduce((n, next) => n + next.bytes, 0);
		requireBudget(retired.length + pending.reduce((n, next) => n + next.parts.length, 0), oldBytes + newBytes);
		const bytes = head.content_bytes + newBytes - oldBytes - Number(!tail);
		if (bytes > TRANSCRIPT_BYTES) throw new TurnStageRequired();
		const nextRevision = revision + 1;
		const abandoned =
			prepareTypedStatement<{ dirty: number }>(
				db,
				`SELECT EXISTS(SELECT 1 FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_revision WHERE ${KEY} AND revision=?) OR EXISTS(SELECT 1 FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_retired WHERE ${KEY} AND retired=?) AS dirty`,
			).get(...key(scope), nextRevision, ...key(scope), nextRevision)?.dirty === 1;
		const now = nextRevision + Number(abandoned || head.turn_staging !== null);
		const end = prepareTypedStatement<PartKey>(
			db,
			`SELECT position,part FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${KEY} ORDER BY position DESC,part DESC LIMIT 1`,
		).get(...key(scope));
		const parts = positionsBetween(end?.position ?? null, null, pending.length).flatMap((position, i) => {
			const next = pending[i];
			if (!next) throw new Error("Missing append turn");
			return turnParts(next, position);
		});
		if (retired.length && tail)
			db.prepare(
				`UPDATE session_transcript_turns INDEXED BY idx_session_transcript_turns_position SET retired=? WHERE ${KEY} AND position=? AND ${VISIBLE}`,
			).run(now, ...key(scope), tail.position, ...visible(head));
		insertTurnParts(db, scope, now, parts, capturedAt);
		advance(
			db,
			scope,
			head,
			now,
			head.turn_count + pending.length - Number(retired.length > 0),
			bytes,
			pending.map(({ digest }) => digest).join(""),
			at,
			abandoned ? nextRevision : head.turn_canceled,
		);
		return true;
	})();
}

export function hideTurnRowsForDeletion(db: TurnDb, scope: TurnScope): void {
	db.prepare(`UPDATE session_transcripts SET turn_storage=2,turn_staging=NULL WHERE ${SCOPE} AND turn_storage=1`).run(
		...args(scope),
	);
}

export function readDeletingTurnPage(db: TurnDb, scope: TurnScope, cursor: Cursor | null) {
	const head = readCleanupHead(db, scope);
	if (head?.turn_storage !== 2) throw new StaleTranscriptWrite("Transcript is not being deleted");
	return readPage(db, scope, head, false, BATCH_BYTES / 2, cursor, undefined, HIDDEN_PAGE_ROWS);
}

export const HIDDEN_DELETE_FAILED = "Transcript rows and their search index could not be removed";
const hiddenDeleteErrors = new WeakSet<Error>();

export function hiddenDeleteReason(error: unknown): string | undefined {
	if (!(error instanceof Error) || !hiddenDeleteErrors.has(error)) return undefined;
	if ("code" in error && error.code === "STALE_EPOCH") return undefined;
	return `${HIDDEN_DELETE_FAILED}: ${error.message}`;
}

function deleteHiddenParts(db: TurnDb, scope: TurnScope, budget: TurnDeleteBudget): void {
	while (budget.until === null || performance.now() < budget.until) {
		budget.until ??= performance.now() + HIDDEN_DELETE.ms;
		const step = {
			rows: Math.min(budget.rows, HIDDEN_DELETE.stepRows),
			bytes: Math.min(budget.bytes, HIDDEN_DELETE.stepBytes),
		};
		const { rows, bytes } = step;
		try {
			if (!cleanParts(db, scope, "position", "1", [], false, step)) return;
		} catch (error) {
			if (error instanceof Error) hiddenDeleteErrors.add(error);
			throw error;
		}
		budget.rows -= rows - step.rows;
		budget.bytes -= bytes - step.bytes;
	}
}

export function deleteTurnRows(db: TurnDb, scope: TurnScope, budget = turnDeleteBudget()): boolean {
	return db.transaction(() => {
		const head = readCleanupHead(db, scope);
		if (!head || head.turn_storage === 0) return false;
		if (head.turn_storage === 1 || head.turn_staging !== null)
			db.prepare(
				`UPDATE session_transcripts SET turn_storage=2,turn_revision=turn_revision+1,turn_staging=NULL,turn_count=0,content_bytes=0 WHERE ${SCOPE}`,
			).run(...args(scope));
		deleteHiddenParts(db, scope, budget);
		if (db.prepare(`SELECT 1 FROM session_transcript_turns WHERE ${KEY} LIMIT 1`).get(...key(scope))) return true;
		db.prepare(`DELETE FROM session_transcripts WHERE ${SCOPE}`).run(...args(scope));
		return false;
	})();
}
