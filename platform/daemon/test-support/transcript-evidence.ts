import assert from "node:assert/strict";
import { hasPendingFtsAdmissionRepair, repairFtsAdmissionStepInTx } from "@signet/core";

type Row = Record<string, unknown>;
type Param = string | number | null;
export type EvidenceDb = { prepare(sql: string): { all(...params: Param[]): unknown[] } };

const TEXT_FTS = "session_transcripts_fts";
const TURNS_FTS = "session_transcript_turns_fts";
const HAS_TERM = "instr(CAST(content AS BLOB),CAST(? AS BLOB))>0";

export function indexTranscripts(db: Parameters<typeof repairFtsAdmissionStepInTx>[0]): void {
	for (const base of [TEXT_FTS, TURNS_FTS] as const)
		for (let step = 0; hasPendingFtsAdmissionRepair(db, base); step++) {
			assert(step < 1000, `${base}: index work did not finish`);
			repairFtsAdmissionStepInTx(db, base);
		}
}

function rows(db: EvidenceDb, sql: string, ...params: Param[]): Row[] {
	return db
		.prepare(sql)
		.all(...params)
		.map((row) => Object.fromEntries(Object.entries(Object(row))));
}

function parts(db: EvidenceDb, head: Row): Row[] {
	const revision = Number(head.turn_revision);
	const canceled = Number(head.turn_canceled);
	return rows(
		db,
		"SELECT id,content,revision,retired FROM session_transcript_turns WHERE agent_id=? AND session_key=? ORDER BY position,part",
		String(head.agent_id),
		String(head.session_key),
	).filter(
		(part) =>
			Number(part.revision) <= revision &&
			part.revision !== canceled &&
			(part.retired === null || Number(part.retired) > revision || part.retired === canceled),
	);
}

export function storedTranscripts(
	db: EvidenceDb,
	where = "1",
	...params: Param[]
): readonly (Row & { readonly content: string })[] {
	return rows(db, `SELECT rowid AS rowid,* FROM session_transcripts WHERE ${where} ORDER BY rowid`, ...params).flatMap(
		(head) => {
			if (head.turn_storage === 0) return [{ ...head, content: String(head.content) }];
			assert.equal(head.content, "", "a session stored as rows keeps no text in its head");
			if (head.turn_storage !== 1) return [];
			const content = parts(db, head)
				.map((part) => part.content)
				.join("")
				.slice(1);
			assert.equal(head.content_bytes, Buffer.byteLength(content), "stored size differs from the visible turns");
			return [{ ...head, content }];
		},
	);
}

export function storedTranscript(db: EvidenceDb, where: string, ...params: Param[]): string | undefined {
	return storedTranscripts(db, where, ...params)[0]?.content;
}

export function assertTranscriptInShard(db: EvidenceDb, head: Row, term: string): void {
	const text = head.turn_storage === 0;
	const base = text ? TEXT_FTS : TURNS_FTS;
	const ids = text
		? [Number(head.rowid)]
		: parts(db, head)
				.filter((part) => String(part.content).includes(term))
				.map((part) => Number(part.id));
	assert(ids.length > 0, `session_transcripts: no visible text contains ${term}`);
	const found = (table: string, id: number) =>
		rows(db, `SELECT rowid FROM ${table} WHERE ${table} MATCH ? AND rowid=?`, `"${term}"`, id).length > 0;
	for (const id of ids) {
		assert(!found(base, id), "session_transcripts: classified evidence in base FTS");
		const shards = rows(
			db,
			"SELECT f.partition_id FROM fts_shard_members f JOIN fts_shard_keys k ON k.id=f.partition_id WHERE f.base=? AND f.rowid=? AND k.agent_id=? AND k.compartment_id IS ? AND k.retired_generation IS NULL",
			base,
			id,
			String(head.agent_id),
			head.compartment_id === null ? null : Number(head.compartment_id),
		);
		assert(
			shards.some((shard) => found(`${base}__admission_${shard.partition_id}`, id)),
			"session_transcripts: evidence missing from shard",
		);
	}
}

export function transcriptPlaces(
	db: EvidenceDb,
	term: string,
	allowed: (compartment: number | null) => boolean = () => false,
): readonly string[] {
	const places = new Set<string>();
	const add = (place: string, compartment: unknown) => {
		const id = compartment === null ? null : Number(compartment);
		if (!allowed(id)) places.add(`${place}:${id}`);
	};
	for (const row of rows(db, `SELECT compartment_id FROM session_transcripts WHERE ${HAS_TERM}`, term))
		add("session_transcripts", row.compartment_id);
	for (const row of rows(
		db,
		`SELECT h.compartment_id,h.turn_storage FROM (SELECT agent_id,session_key FROM session_transcript_turns WHERE ${HAS_TERM}) t LEFT JOIN session_transcripts h USING(agent_id,session_key)`,
		term,
	))
		add(
			row.turn_storage === null ? "session_transcript_turns without head" : "session_transcript_turns",
			row.compartment_id,
		);
	const keys = new Map(
		rows(db, "SELECT base,id,compartment_id FROM fts_shard_keys").map((key) => [
			`${key.base}__admission_${key.id}`,
			key.compartment_id,
		]),
	);
	for (const { name } of rows(
		db,
		"SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL%' AND (name GLOB ? OR name GLOB ?)",
		`${TEXT_FTS}*`,
		`${TURNS_FTS}*`,
	)) {
		const table = String(name);
		if (rows(db, `SELECT rowid FROM ${table} WHERE ${table} MATCH ? LIMIT 1`, `"${term}"`).length === 0) continue;
		add(table, keys.get(table) ?? /__c(\d+)$/.exec(table)?.[1] ?? null);
	}
	for (const { base, rowid } of rows(
		db,
		"SELECT base,rowid FROM fts_shard_members m WHERE (base=? AND rowid>0 AND NOT EXISTS(SELECT 1 FROM session_transcript_turns WHERE id=m.rowid)) OR (base=? AND NOT EXISTS(SELECT 1 FROM session_transcripts WHERE rowid=m.rowid))",
		TURNS_FTS,
		TEXT_FTS,
	))
		places.add(`fts_shard_members without row:${base}:${rowid}`);
	for (const { base, rowid } of rows(
		db,
		"SELECT base,rowid FROM fts_shard_dirty WHERE base IN (?,?)",
		TURNS_FTS,
		TEXT_FTS,
	))
		places.add(`fts_shard_dirty:${base}:${rowid}`);
	return [...places].sort();
}

export function assertOnceInOrder(content: string, turns: readonly string[]): void {
	let from = 0;
	for (const turn of turns) {
		assert.equal(content.split(turn).length - 1, 1, `${turn}: not stored exactly once`);
		const at = content.indexOf(turn);
		assert(at >= from, `${turn}: stored out of order`);
		from = at + turn.length;
	}
}
