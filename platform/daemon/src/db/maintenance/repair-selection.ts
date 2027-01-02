import type { ReadDb, WriteDb } from "../owner/accessor";
import { dbOwnerQuery, ownerStatement } from "../owner/runtime";
import { domainParentCall } from "@signet/core-binding";

const UNLINKED = `FROM memories
	 WHERE is_deleted = 0
	   AND COALESCE(NULLIF(agent_id, ''), 'default') = ?
	   AND id NOT IN (SELECT DISTINCT memory_id FROM memory_entity_mentions)`;

const UNHINTED = `FROM memories m
	 WHERE m.is_deleted = 0 AND m.scope IS NULL AND m.superseded_by IS NULL AND m.visibility<>'archived'
	   AND EXISTS (SELECT 1 FROM agents a WHERE a.id=m.agent_id AND a.archived_at IS NULL)
	   AND NOT EXISTS (SELECT 1 FROM agent_purge_progress p WHERE p.agent_id=m.agent_id)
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
	const batch = db
		.prepare(
			`SELECT m.id,m.version,m.agent_id,m.project,m.compartment_id ${UNHINTED} AND m.id > ? ORDER BY m.id LIMIT ?`,
		)
		.all(after, limit);
	const now = new Date().toISOString();
	let enqueued = 0;
	let cursor = after;
	for (const row of batch) {
		if (
			!isRecord(row) ||
			typeof row.id !== "string" ||
			typeof row.version !== "number" ||
			typeof row.agent_id !== "string" ||
			(row.project !== null && typeof row.project !== "string") ||
			(row.compartment_id !== null && typeof row.compartment_id !== "number")
		)
			throw new Error("Invalid hint backfill row");
		const result = domainParentCall(
			db,
			"job.enqueueHints",
			{
				requestId: crypto.randomUUID(),
				now,
				deadlineMs: 3_000,
				actor: { kind: "principal", principal: { kind: "local" } },
				target: {
					kind: "agent",
					scope: { agentId: row.agent_id, project: row.project, compartmentId: row.compartment_id, sessionKey: null },
				},
			},
			{ memory: { id: row.id, version: row.version }, attemptCap: 3 },
		);
		if (!result.reused) enqueued++;
		cursor = row.id;
	}
	return { enqueued, processed: batch.length, cursor };
}

export function countUnhinted(db: ReadDb, after: string): number {
	return countRows(db, `${UNHINTED} AND m.id > ?`, after);
}

export interface BackgroundRunSession {
	readonly agentId: string;
	readonly sessionKey: string;
	readonly project: string;
	readonly generation: number;
}

export const DEDUP_AGENT = "COALESCE(NULLIF(m.agent_id, ''), 'default') = ?";
export const DEDUP_IDENTITY = `json_object('agentId', m.agent_id, 'project', COALESCE(m.project, ''), 'scope', m.scope, 'visibility', COALESCE(m.visibility, 'global'), 'compartmentId', m.compartment_id)`;
export const DEDUP_MEMBER = `m.is_deleted = 0 AND ${DEDUP_AGENT} AND ${DEDUP_IDENTITY} = ?`;
export const DEDUP_UNPROTECTED = "m.pinned = 0 AND m.manual_override = 0";

export const EMBEDDING_INDEX_STATE_TABLE_SQL =
	"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'embedding_index_state'";
export const ACTIVE_EMBEDDING_PROFILE_SQL = "SELECT active_profile_json FROM embedding_index_state WHERE id = 1";

const CURRENT_EMBEDDING = `e.id = (SELECT n.id FROM embeddings n
	WHERE n.source_type = 'memory' AND n.source_id = m.id ORDER BY n.created_at DESC, n.id DESC LIMIT 1)`;

const nearSeed = (table: string): string => `${table} s CROSS JOIN ${table} v
	WHERE s.id = ? AND v.embedding MATCH s.embedding AND v.k = ?`;

export function semanticCandidatesSql(table: string): string {
	return `SELECT m.id, m.content, m.created_at AS createdAt, e.id AS embeddingId, ${DEDUP_IDENTITY} AS identity
			 FROM memories m
			 JOIN embeddings e ON e.source_type = 'memory' AND e.source_id = m.id AND ${CURRENT_EMBEDDING}
			 JOIN ${table} v ON v.id = e.id
			 WHERE m.is_deleted = 0 AND ${DEDUP_UNPROTECTED}
			   AND ${DEDUP_AGENT}
			   AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))
			 ORDER BY m.created_at DESC, m.id DESC
			 LIMIT ?`;
}

export function semanticWindowSql(table: string): string {
	return `WITH hits AS MATERIALIZED (
			SELECT v.id, v.distance FROM ${nearSeed(table)}
		 )
		 SELECT m.id, e.id AS embeddingId, hits.distance,
			CASE WHEN ${DEDUP_MEMBER} AND ${DEDUP_UNPROTECTED} AND ${CURRENT_EMBEDDING} THEN m.content END AS content
		 FROM hits
		 LEFT JOIN embeddings e ON e.id = hits.id AND e.source_type = 'memory'
		 LEFT JOIN memories m ON m.id = e.source_id
		 ORDER BY hits.distance`;
}

export function semanticIdentityNeighborsSql(table: string): string {
	return `SELECT m.id, e.id AS embeddingId, m.content, v.distance
			 FROM ${table} s
			 CROSS JOIN ${table} v
			 JOIN embeddings e ON e.id = v.id
			 JOIN memories m ON m.id = e.source_id
			 WHERE s.id = ? AND v.embedding MATCH s.embedding AND v.k = ?
			   AND v.id IN (
				SELECT e.id FROM memories m
				JOIN embeddings e ON e.source_type = 'memory' AND e.source_id = m.id AND ${CURRENT_EMBEDDING}
				JOIN ${table}_rowids stored ON stored.id = e.id
				WHERE ${DEDUP_MEMBER} AND ${DEDUP_UNPROTECTED}
			   )
			 ORDER BY v.distance`;
}

export async function backgroundRunSessions(
	agentId: string,
	directories: readonly string[],
	limit: number,
	includePending = true,
): Promise<{ readonly sessions: readonly BackgroundRunSession[]; readonly total: number }> {
	const rows = await dbOwnerQuery(
		ownerStatement(
			`SELECT s.agent_id, s.session_key, s.project, COALESCE(d.generation, 1) AS generation, COUNT(*) OVER () AS total
			   FROM (
			     SELECT agent_id, session_key, project, MIN(unfinished) FROM (
			       SELECT agent_id, IIF(session_key GLOB 'session:*', substr(session_key, 9), session_key) AS session_key,
			              project, 0 AS unfinished
			         FROM session_transcripts
			        WHERE +agent_id = ?1 AND turn_storage<>2 AND project IN (SELECT value FROM json_each(?2))
			        UNION ALL
			       SELECT agent_id, session_key, project, 1 FROM session_transcript_deletions
			        WHERE ?4 AND agent_id = ?1 AND hard = 1 AND phase <> 'complete'
			          AND project IN (SELECT value FROM json_each(?2))
			     ) GROUP BY agent_id, session_key
			   ) s
			   LEFT JOIN session_transcript_deletions d ON d.agent_id = ?1 AND d.session_key = s.session_key
			  ORDER BY s.session_key LIMIT ?3`,
			[agentId, JSON.stringify(directories), limit, Number(includePending)],
			"all",
		),
		{ operation: "repair.background-sessions.read", lane: "read" },
	);
	const found = (Array.isArray(rows) ? rows : []).filter(isRecord);
	return {
		sessions: found
			.filter((row) => typeof row.agent_id === "string" && row.agent_id.length > 0)
			.map(({ agent_id, session_key, project, generation }) => ({
				agentId: String(agent_id),
				sessionKey: String(session_key),
				project: String(project),
				generation: Number(generation),
			})),
		total: Number(found[0]?.total ?? 0),
	};
}
