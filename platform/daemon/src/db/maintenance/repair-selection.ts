import type { ReadDb, WriteDb } from "../owner/accessor";
import { enqueueHintsJob } from "../../workers/prospective-index.js";

const UNLINKED = `FROM memories
	 WHERE is_deleted = 0
	   AND COALESCE(NULLIF(agent_id, ''), 'default') = ?
	   AND id NOT IN (SELECT DISTINCT memory_id FROM memory_entity_mentions)`;

const UNHINTED = `FROM memories m
	 WHERE m.is_deleted = 0 AND m.scope IS NULL
	   AND m.id NOT IN (SELECT DISTINCT memory_id FROM memory_hints)
	   AND m.id NOT IN (
	     SELECT memory_id FROM memory_jobs
	      WHERE job_type = 'prospective_index' AND status IN ('pending', 'leased') AND memory_id IS NOT NULL
	   )`;

export interface MemoryRow {
	readonly id: string;
	readonly content: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null;
}

function countRows(db: ReadDb, sql: string, ...args: readonly string[]): number {
	const row: unknown = db.prepare(`SELECT COUNT(*) AS n ${sql}`).get(...args);
	return isRecord(row) && typeof row.n === "number" ? row.n : 0;
}

function memoryRows(db: ReadDb, sql: string, ...args: readonly (string | number)[]): readonly MemoryRow[] {
	return db
		.prepare(sql)
		.all(...args)
		.flatMap((row: unknown) =>
			isRecord(row) && typeof row.id === "string" && typeof row.content === "string"
				? [{ id: row.id, content: row.content }]
				: [],
		);
}

export function unlinkedMemories(db: ReadDb, agentId: string, after: string, limit: number): readonly MemoryRow[] {
	return memoryRows(db, `SELECT id, content ${UNLINKED} AND id > ? ORDER BY id LIMIT ?`, agentId, after, limit);
}

export function countUnlinked(db: ReadDb, agentId: string, after = ""): number {
	return countRows(db, `${UNLINKED} AND id > ?`, agentId, after);
}

export function enqueueHintBatch(
	db: WriteDb,
	after: string,
	limit: number,
): { readonly enqueued: number; readonly processed: number; readonly cursor: string } {
	const batch = memoryRows(db, `SELECT m.id, m.content ${UNHINTED} AND m.id > ? ORDER BY m.id LIMIT ?`, after, limit);
	let enqueued = 0;
	for (const memory of batch) if (enqueueHintsJob(db, memory.id, memory.content)) enqueued += 1;
	return { enqueued, processed: batch.length, cursor: batch.at(-1)?.id ?? after };
}

export function countUnhinted(db: ReadDb, after: string): number {
	return countRows(db, `${UNHINTED} AND m.id > ?`, after);
}
