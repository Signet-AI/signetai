import { createHash, randomUUID } from "node:crypto";
import { prepareTypedStatement } from "../../db/owner/accessor";
import type { TranscriptTurn } from "./jsonl";
import { BATCH_BYTES, encodeTurn, type EncodedTurn, LABEL, LIVE_BYTES, PART_BYTES } from "./turn-parts";
import { positionsBetween } from "./turn-positions";

export type TurnDb = Parameters<typeof prepareTypedStatement>[0] & {
	transaction<T>(fn: () => T): () => T;
};
export type TurnScope = { agentId: string; sessionKey: string; compartmentId: number | null };
export type TurnKey = { position: Uint8Array; digest: string };
export type PartKey = { position: Uint8Array; part: number };
type Cursor = PartKey & { offset: number };
type Part = PartKey & { content: Uint8Array };
type Head = {
	turn_storage: number;
	turn_revision: number;
	turn_canceled: number;
	turn_staging: string | null;
	turn_count: number;
	content_bytes: number;
	content_hash: string | null;
	project: string | null;
	source_id: string | null;
};
export type Plan = { count: number; bytes: number; batches: readonly Batch[]; change: string };
export type Batch = { retire: readonly PartKey[]; insert: readonly Insert[] };
export type Insert = {
	position: Uint8Array;
	part: number;
	content: string;
	role: TranscriptTurn["role"];
	digest: string;
};
type Stage = { revision: number; token: string };
const stageProgress = (value: string | null) => Number(value?.split(":")[1]);
const SCOPE = "agent_id=? AND session_key=? AND compartment_id IS ?";
const VISIBLE = "revision<=? AND revision<>? AND (retired IS NULL OR retired>? OR retired=?)";
const PARTS = BATCH_BYTES / PART_BYTES;
const KEY_ROWS = 499;

export class StaleTranscriptWrite extends Error {}

function args(scope: TurnScope) {
	return [scope.agentId, scope.sessionKey, scope.compartmentId];
}

function visible(head: Head) {
	return [head.turn_revision, head.turn_canceled, head.turn_revision, head.turn_canceled];
}

export function readTurnHead(db: TurnDb, scope: TurnScope) {
	return (
		prepareTypedStatement<Head>(
			db,
			`SELECT turn_storage,turn_revision,turn_canceled,turn_staging,turn_count,content_bytes,content_hash,project,source_id FROM session_transcripts WHERE ${SCOPE}`,
		).get(...args(scope)) ?? undefined
	);
}

function requireHead(db: TurnDb, scope: TurnScope, revision: number, token?: string) {
	const head = readTurnHead(db, scope);
	if (
		head?.turn_storage !== 1 ||
		head.turn_revision !== revision ||
		(token !== undefined && head.turn_staging?.split(":")[0] !== token)
	)
		throw new StaleTranscriptWrite("Transcript revision or staging token changed");
	return head;
}

export function readTurnKeys(db: TurnDb, scope: TurnScope, revision: number, after: Uint8Array | null) {
	const head = requireHead(db, scope, revision);
	return prepareTypedStatement<TurnKey>(
		db,
		`SELECT position,lower(hex(turn_hash)) AS digest FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_keys WHERE ${SCOPE} AND part=0 AND ${VISIBLE}${after ? " AND position>?" : ""} ORDER BY position LIMIT ${KEY_ROWS}`,
	).all(...args(scope), ...visible(head), ...(after ? [after] : []));
}

export function readTurnParts(db: TurnDb, scope: TurnScope, revision: number, after: PartKey | null) {
	const head = requireHead(db, scope, revision);
	return prepareTypedStatement<PartKey>(
		db,
		`SELECT position,part FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${SCOPE} AND ${VISIBLE}${after ? " AND (position,part)>(?,?)" : ""} ORDER BY position,part LIMIT ${KEY_ROWS}`,
	).all(...args(scope), ...visible(head), ...(after ? [after.position, after.part] : []));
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
	const head = requireHead(db, scope, revision);
	if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > BATCH_BYTES)
		throw new RangeError("Invalid transcript page size");
	const reverse = direction === "backward";
	const sort = reverse ? "DESC" : "ASC";
	const bindings = [...args(scope), ...visible(head)];
	const rows = prepareTypedStatement<Part>(
		db,
		`SELECT position,part,CAST(content AS BLOB) AS content FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${SCOPE} AND ${VISIBLE}${position ? " AND position=?" : ""}${cursor ? ` AND (position,part) ${reverse ? "<=" : ">="} (?,?)` : ""} ORDER BY position ${sort},part ${sort} LIMIT ${PARTS}`,
	).all(...bindings, ...(position ? [position] : []), ...(cursor ? [cursor.position, cursor.part] : []));
	const first =
		position ??
		prepareTypedStatement<PartKey>(
			db,
			`SELECT position,part FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${SCOPE} AND ${VISIBLE} ORDER BY position,part LIMIT 1`,
		).get(...bindings)?.position;
	const slices: Uint8Array[] = [];
	let next: Cursor | null = null;
	for (const row of rows) {
		const minimum = Number(row.part === 0 && first !== undefined && Buffer.compare(row.position, first) === 0);
		const size = row.content.length;
		const same = cursor?.part === row.part && Buffer.compare(cursor.position, row.position) === 0;
		const offset = same ? cursor.offset : reverse ? size : minimum;
		const take = Math.min(bytes, reverse ? offset - minimum : size - offset);
		if (take > 0)
			slices.push(reverse ? row.content.subarray(offset - take, offset) : row.content.subarray(offset, offset + take));
		bytes -= take;
		next = { position: row.position, part: row.part, offset: offset + (reverse ? -take : take) };
		if (!bytes) break;
	}
	return {
		bytes: Buffer.concat(reverse ? slices.reverse() : slices),
		cursor: !bytes || rows.length === PARTS ? next : null,
	};
}

export function seekTranscriptByte(db: TurnDb, scope: TurnScope, revision: number, offset: number, after?: PartKey) {
	const head = requireHead(db, scope, revision);
	if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid transcript byte offset");
	if (offset >= head.content_bytes) return { kind: "end" } as const;
	const parts = prepareTypedStatement<PartKey & { bytes: number }>(
		db,
		`SELECT position,part,octet_length(content) AS bytes FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${SCOPE} AND ${VISIBLE}${after ? " AND (position,part)>(?,?)" : ""} ORDER BY position,part LIMIT ${KEY_ROWS}`,
	).all(...args(scope), ...visible(head), ...(after ? [after.position, after.part] : []));
	let skip = Number(!after);
	for (const { position, part, bytes } of parts) {
		if (offset < bytes - skip) return { kind: "found", cursor: { position, part, offset: offset + skip } } as const;
		offset -= bytes - skip;
		skip = 0;
	}
	const last = parts.at(-1);
	return last && parts.length === KEY_ROWS
		? ({ kind: "more", after: last, remaining: offset } as const)
		: ({ kind: "end" } as const);
}

export function readTurnNeighbors(db: TurnDb, scope: TurnScope, revision: number, position: Uint8Array) {
	const head = requireHead(db, scope, revision);
	return ["<", "=", ">"].map((op) =>
		prepareTypedStatement<TurnKey>(
			db,
			`SELECT position,lower(hex(turn_hash)) AS digest FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_keys WHERE ${SCOPE} AND part=0 AND ${VISIBLE} AND position${op}? ORDER BY position ${op === "<" ? "DESC" : "ASC"} LIMIT 1`,
		).get(...args(scope), ...visible(head), position),
	);
}

function insert(db: TurnDb, scope: TurnScope, head: Head, revision: number, parts: readonly Insert[], at: string) {
	const statement = db.prepare(
		`INSERT INTO session_transcript_turns(agent_id,session_key,compartment_id,project,source_id,position,part,revision,role,captured_at,turn_hash,content) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
	);
	for (const row of parts)
		statement.run(
			...args(scope),
			head.project,
			head.source_id,
			row.position,
			row.part,
			revision,
			row.role,
			at,
			row.part === 0 ? Buffer.from(row.digest, "hex") : null,
			row.content,
		);
}

export function turnParts(turn: EncodedTurn, position: Uint8Array): Insert[] {
	const { role, digest } = turn;
	return turn.parts.map((content, part) => ({ position, part, role, digest, content }));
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
) {
	const hash = createHash("sha256")
		.update(head.content_hash ?? "")
		.update("\0")
		.update(change)
		.digest("hex");
	db.prepare(
		`UPDATE session_transcripts SET turn_revision=?,turn_staging=NULL,turn_canceled=?,turn_count=?,content_bytes=?,content_hash=?,updated_at=?,completed_at=NULL WHERE ${SCOPE}`,
	).run(revision, canceled, count, bytes, hash, at, ...args(scope));
}

export function beginTurnStage(db: TurnDb, scope: TurnScope, revision: number): Stage {
	return db.transaction(() => {
		requireHead(db, scope, revision);
		const token = randomUUID();
		db.prepare(`UPDATE session_transcripts SET turn_staging=? WHERE ${SCOPE}`).run(`${token}:-1`, ...args(scope));
		return { revision, token };
	})();
}

export function cleanTurnRows(db: TurnDb, scope: TurnScope, stage?: Stage): boolean {
	return db.transaction(() => {
		const head = stage ? requireHead(db, scope, stage.revision, stage.token) : readTurnHead(db, scope);
		if (head?.turn_storage !== 1 || (stage ? stageProgress(head.turn_staging) !== -1 : head.turn_staging !== null))
			return false;
		const { turn_revision: rev, turn_canceled: canceled } = head;
		const cleanup: [string, number, "delete" | "reset"][] = [
			["revision>?", rev, "delete"],
			["retired>?", rev, "reset"],
		];
		if (canceled) cleanup.push(["revision=?", canceled, "delete"], ["retired=?", canceled, "reset"]);
		cleanup.push(["retired<=?", rev, "delete"]);
		for (const [condition, value, action] of cleanup) {
			const index = condition.startsWith("revision") ? "revision" : "retired";
			const target = `id IN (SELECT id FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_${index} WHERE ${SCOPE} AND ${condition} LIMIT ${PARTS})`;
			const touched = prepareTypedStatement<{ id: number }>(
				db,
				action === "delete"
					? `DELETE FROM session_transcript_turns WHERE ${target} RETURNING id`
					: `UPDATE session_transcript_turns SET retired=NULL WHERE ${target} RETURNING id`,
			).all(...args(scope), value);
			if (touched.length) return true;
		}
		if (canceled || stage)
			db.prepare(`UPDATE session_transcripts SET turn_canceled=0,turn_staging=? WHERE ${SCOPE}`).run(
				stage ? `${stage.token}:0` : null,
				...args(scope),
			);
		return false;
	})();
}

export function stageTurnBatch(db: TurnDb, scope: TurnScope, stage: Stage, batch: Batch, index: number, at: string) {
	db.transaction(() => {
		const head = requireHead(db, scope, stage.revision, stage.token);
		if (index < 0 || stageProgress(head.turn_staging) !== index)
			throw new StaleTranscriptWrite("Unexpected stage batch");
		if (batch.insert.length + batch.retire.length > PARTS) throw new RangeError("Transcript batch exceeds budget");
		const revision = stage.revision + 1;
		const retire = db.prepare(
			`UPDATE session_transcript_turns SET retired=? WHERE ${SCOPE} AND position=? AND part=? AND ${VISIBLE}`,
		);
		for (const { position, part } of batch.retire)
			retire.run(revision, ...args(scope), position, part, ...visible(head));
		insert(db, scope, head, revision, batch.insert, at);
		db.prepare(`UPDATE session_transcripts SET turn_staging=? WHERE ${SCOPE}`).run(
			`${stage.token}:${index + 1}`,
			...args(scope),
		);
	})();
}

export function publishTurnStage(db: TurnDb, scope: TurnScope, stage: Stage, plan: Plan, at: string) {
	db.transaction(() => {
		const head = requireHead(db, scope, stage.revision, stage.token);
		if (stageProgress(head.turn_staging) !== plan.batches.length)
			throw new StaleTranscriptWrite("Transcript staging is incomplete");
		if (plan.batches.length) advance(db, scope, head, stage.revision + 1, plan.count, plan.bytes, plan.change, at);
		else db.prepare(`UPDATE session_transcripts SET turn_staging=NULL WHERE ${SCOPE}`).run(...args(scope));
	})();
}

export function appendTranscriptTurn(db: TurnDb, scope: TurnScope, revision: number, turn: TranscriptTurn, at: string) {
	return db.transaction(() => {
		const head = requireHead(db, scope, revision);
		const tail = prepareTypedStatement<TurnKey & { role: string }>(
			db,
			`SELECT position,role,lower(hex(turn_hash)) AS digest FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_keys WHERE ${SCOPE} AND part=0 AND ${VISIBLE} ORDER BY position DESC LIMIT 1`,
		).get(...args(scope), ...visible(head));
		const next = encodeTurn(turn);
		if (next.bytes > LIVE_BYTES) throw new RangeError("Transcript turn requires staging");
		if (tail?.digest === next.digest) return false;
		let oldBytes = 0;
		if (turn.role === "assistant" && tail?.role === turn.role) {
			const page = readTranscriptPage(db, scope, revision, "forward", LIVE_BYTES, null, tail.position);
			const old = page.bytes.toString().slice(LABEL.assistant.length);
			if (old.startsWith(`${turn.content}\n`)) return false;
			if (!page.cursor && turn.content.startsWith(`${old}\n`)) oldBytes = page.bytes.length + 1;
		}
		const nextRevision = revision + 1;
		const abandoned =
			head.turn_staging !== null &&
			(stageProgress(head.turn_staging) > 0 ||
				prepareTypedStatement<{ dirty: number }>(
					db,
					`SELECT EXISTS(SELECT 1 FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_revision WHERE ${SCOPE} AND revision=?) OR EXISTS(SELECT 1 FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_retired WHERE ${SCOPE} AND retired=?) AS dirty`,
				).get(...args(scope), nextRevision, ...args(scope), nextRevision)?.dirty === 1);
		const canceled = abandoned ? nextRevision : head.turn_canceled;
		const now = revision + (head.turn_staging === null ? 1 : 2);
		const end = prepareTypedStatement<PartKey>(
			db,
			`SELECT position,part FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${SCOPE} ORDER BY position DESC,part DESC LIMIT 1`,
		).get(...args(scope));
		const [position] = positionsBetween(end?.position ?? null, null, 1);
		if (!position) throw new Error("Missing append position");
		if (oldBytes && tail)
			db.prepare(`UPDATE session_transcript_turns SET retired=? WHERE ${SCOPE} AND position=? AND ${VISIBLE}`).run(
				now,
				...args(scope),
				tail.position,
				...visible(head),
			);
		insert(db, scope, head, now, turnParts(next, position), at);
		advance(
			db,
			scope,
			head,
			now,
			head.turn_count + Number(!oldBytes),
			head.content_bytes + next.bytes - oldBytes - Number(!tail),
			next.digest,
			at,
			canceled,
		);
		return true;
	})();
}

export function deleteTurnRows(db: TurnDb, scope: TurnScope): boolean {
	return db.transaction(() => {
		const head = readTurnHead(db, scope);
		if (!head || head.turn_storage === 0) return false;
		if (head.turn_storage === 1) {
			db.prepare(
				`UPDATE session_transcripts SET turn_storage=2,turn_revision=turn_revision+1,turn_staging=NULL,turn_count=0,content_bytes=0 WHERE ${SCOPE}`,
			).run(...args(scope));
			return true;
		}
		const rows = prepareTypedStatement<{ id: number }>(
			db,
			`DELETE FROM session_transcript_turns WHERE id IN (SELECT id FROM session_transcript_turns INDEXED BY idx_session_transcript_turns_position WHERE ${SCOPE} ORDER BY position,part LIMIT ${PARTS}) RETURNING id`,
		).all(...args(scope));
		if (rows.length) return true;
		db.prepare(`DELETE FROM session_transcripts WHERE ${SCOPE}`).run(...args(scope));
		return false;
	})();
}
