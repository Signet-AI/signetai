import { type ReadDb, prepareTypedStatement } from "../../db/owner/accessor";

export interface UnembeddedRow {
	readonly id: string;
	readonly content: string;
	readonly contentHash: string | null;
	readonly agentId: string | null;
	readonly knownCrossAgentHashConflict?: 0 | 1;
}

export interface StaleEmbeddingRow {
	readonly id: string;
	readonly content: string;
	readonly contentHash: string;
	readonly currentModel: string | null;
	readonly agentId: string;
	readonly project: string | null;
	readonly compartmentId: number | null;
	readonly version: number;
}

export interface MigrationEmbeddingRow extends UnembeddedRow {
	readonly currentModel: string | null;
	readonly currentDimensions: number | null;
}

export interface MigrationEmbeddingSource {
	readonly model: string | null;
	readonly dimensions: number | null;
	readonly count: number;
}

const migrationWhere = `COALESCE(NULLIF(m.agent_id, ''), 'default') = ? AND m.is_deleted = 0 AND m.content_hash IS NOT NULL AND trim(m.content_hash) <> ''
			 AND (? = 1 OR m.embedding_model IS NULL OR m.embedding_model <> ? OR NOT EXISTS (
			 SELECT 1 FROM embeddings e WHERE e.source_type = 'memory' AND e.source_id = m.id AND e.dimensions = ?))`;

export function listEmbeddingMigrationRows(
	db: ReadDb,
	model: string,
	dimensions: number,
	all: boolean,
	limit: number,
	agentId: string,
	after = "",
): ReadonlyArray<MigrationEmbeddingRow> {
	return db
		.prepare(
			`SELECT m.id, m.content, m.content_hash AS contentHash, m.agent_id AS agentId, m.embedding_model AS currentModel,
				(SELECT e.dimensions FROM embeddings e WHERE e.source_type = 'memory' AND e.source_id = m.id LIMIT 1) AS currentDimensions
			 FROM memories m WHERE ${migrationWhere} AND m.id > ?
			 ORDER BY m.id ASC LIMIT ?`,
		)
		.all(agentId, all ? 1 : 0, model, dimensions, after, limit) as MigrationEmbeddingRow[];
}

export function countEmbeddingMigrationRows(
	db: ReadDb,
	model: string,
	dimensions: number,
	all: boolean,
	agentId: string,
): number {
	return count(
		db,
		`SELECT COUNT(*) AS n FROM memories m WHERE ${migrationWhere}`,
		agentId,
		all ? 1 : 0,
		model,
		dimensions,
	);
}

export function listEmbeddingMigrationSources(
	db: ReadDb,
	model: string,
	dimensions: number,
	all: boolean,
	agentId: string,
): ReadonlyArray<MigrationEmbeddingSource> {
	return db
		.prepare(
			`SELECT m.embedding_model AS model,
				(SELECT e.dimensions FROM embeddings e WHERE e.source_type = 'memory' AND e.source_id = m.id LIMIT 1) AS dimensions,
				COUNT(*) AS count
			 FROM memories m WHERE ${migrationWhere}
			 GROUP BY m.embedding_model, dimensions
			 ORDER BY count DESC, model ASC`,
		)
		.all(agentId, all ? 1 : 0, model, dimensions) as MigrationEmbeddingSource[];
}

function count(db: ReadDb, sql: string, ...args: readonly unknown[]): number {
	const row = db.prepare(sql).get(...args) as { n: number } | undefined;
	return row?.n ?? 0;
}

function embeddingRepairBackoffFilter(
	model: string | undefined,
	now: string,
): { readonly clause: string; readonly params: readonly string[] } {
	if (model === undefined) return { clause: "", params: [] };
	return {
		clause: `AND NOT EXISTS (
		     SELECT 1 FROM embedding_repair_backoff b
		     WHERE b.memory_id = m.id
		       AND b.model = ?
		       AND (m.content_hash IS NULL OR b.content_hash = m.content_hash)
		       AND b.retry_at > ?
		   )`,
		params: [model, now],
	};
}

function countUnembedded(db: ReadDb, agentId?: string): number {
	const scoped = agentId !== undefined;
	return count(
		db,
		`SELECT COUNT(*) AS n FROM memories m
		 WHERE m.is_deleted = 0
		   AND ${NOT_ERASING}
		   ${scoped ? "AND COALESCE(NULLIF(trim(m.agent_id), ''), 'default') = ?" : ""}
		   AND NOT EXISTS (
		     SELECT 1 FROM embeddings e
		     WHERE e.source_type = 'memory' AND e.source_id = m.id
		   )`,
		...(scoped ? [agentId] : []),
	);
}

export function countUnembeddedMemories(db: ReadDb, agentId: string): number {
	return countUnembedded(db, agentId);
}

export function listUnembeddedMemories(
	db: ReadDb,
	limit: number,
	agentId: string,
	model?: string,
	now = new Date().toISOString(),
): ReadonlyArray<UnembeddedRow> {
	const backoff = embeddingRepairBackoffFilter(model, now);
	return db
		.prepare(
			`SELECT m.id, m.content, m.content_hash AS contentHash, m.agent_id AS agentId,
				0 AS knownCrossAgentHashConflict
			 FROM memories m
			 WHERE m.is_deleted = 0
			   AND COALESCE(NULLIF(trim(m.agent_id), ''), 'default') = ? AND ${NOT_ERASING}
			   ${backoff.clause}
			   AND NOT EXISTS (
			     SELECT 1 FROM embeddings e
			     WHERE e.source_type = 'memory' AND e.source_id = m.id
			   )
			 ORDER BY m.created_at ASC, m.id ASC
			 LIMIT ?`,
		)
		.all(agentId, ...backoff.params, limit) as UnembeddedRow[];
}

const NOT_ERASING = "NOT EXISTS (SELECT 1 FROM agent_erasure_fence p WHERE p.agent_id=m.agent_id)";

export function countAllUnembeddedMemories(db: ReadDb): number {
	return countUnembedded(db);
}

export function listAllUnembeddedMemories(
	db: ReadDb,
	limit: number,
	model?: string,
	now = new Date().toISOString(),
): ReadonlyArray<UnembeddedRow> {
	const backoff = embeddingRepairBackoffFilter(model, now);
	return db
		.prepare(
			`SELECT m.id, m.content, m.content_hash AS contentHash, m.agent_id AS agentId,
				0 AS knownCrossAgentHashConflict
			 FROM memories m
			 WHERE m.is_deleted = 0
			   AND ${NOT_ERASING}
			   ${backoff.clause}
			   AND NOT EXISTS (
			     SELECT 1 FROM embeddings e
			     WHERE e.source_type = 'memory' AND e.source_id = m.id
			   )
			 ORDER BY m.created_at ASC, m.id ASC
			 LIMIT ?`,
		)
		.all(...backoff.params, limit) as UnembeddedRow[];
}

export function listStaleEmbeddingRows(
	db: ReadDb,
	model: string,
	limit: number,
	now: string,
	agentId?: string,
): ReadonlyArray<StaleEmbeddingRow> {
	const scope = agentId === undefined ? "m.agent_id IS NOT NULL AND trim(m.agent_id) <> ''" : "m.agent_id = ?";
	const params = agentId === undefined ? [model, now, model, limit] : [model, agentId, now, model, limit];
	return prepareTypedStatement<StaleEmbeddingRow>(
		db,
		`SELECT m.id, m.content, m.content_hash AS contentHash, m.embedding_model AS currentModel,
		        m.agent_id AS agentId, m.project, m.compartment_id AS compartmentId, m.version
		 FROM memories m
		 LEFT JOIN embedding_repair_backoff b
		   ON b.memory_id = m.id AND b.content_hash = m.content_hash AND b.model = ?
		 WHERE ${scope} AND m.is_deleted = 0
		   AND NOT EXISTS (SELECT 1 FROM agent_write_fence f WHERE f.agent_id=m.agent_id)
		   AND m.content_hash IS NOT NULL AND trim(m.content_hash) <> ''
		   AND (b.retry_at IS NULL OR b.retry_at <= ?)
		   AND (m.embedding_model IS NOT NULL AND m.embedding_model <> ? OR NOT EXISTS (
		     SELECT 1 FROM embeddings e
		     WHERE e.source_type = 'memory' AND e.source_id = m.id AND e.agent_id = m.agent_id
		       AND e.compartment_id IS m.compartment_id
		       AND e.content_hash IN (m.content_hash, m.content_hash || ':' || m.scope,
		         CASE WHEN m.source_type='document' AND m.type='document_chunk' THEN 'memory:'||m.agent_id||':'||m.id||':'||m.content_hash END)
		   ))
		 ORDER BY m.updated_at DESC, m.id
		 LIMIT ?`,
	)
		.all(...params)
		.map((row) => ({ ...row, project: row.project?.trim() ? row.project : null }));
}
