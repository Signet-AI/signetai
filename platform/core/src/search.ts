import { createRequire } from "node:module";
import { pure } from "@signet/core-binding";
import type { ReadScope } from "./read-scope";
let native: typeof import("@signet/native") | null = null;
try {
	const esmRequire = createRequire(import.meta.url);
	native = esmRequire("@signet/native");
} catch {}

function tsCosineSimilarity(a: Float32Array, b: Float32Array): number {
	if (a.length === 0 || a.length !== b.length) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;

	for (let i = 0; i < a.length; i++) {
		const left = a[i] ?? Number.NaN;
		const right = b[i] ?? Number.NaN;
		if (!Number.isFinite(left) || !Number.isFinite(right)) return 0;
		dot += left * right;
		normA += left * left;
		normB += right * right;
	}

	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return Number.isFinite(denom) && denom > 0 ? dot / denom : 0;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
	if (a.length === 0 || a.length !== b.length || !a.every(Number.isFinite) || !b.every(Number.isFinite)) return 0;
	if (native !== null) {
		const score = native.cosineSimilarity(a, b);
		return Number.isFinite(score) ? Math.max(-1, Math.min(1, score)) : 0;
	}
	return tsCosineSimilarity(a, b);
}
interface VectorSearchTables {
	readonly projection: "vec_embeddings" | "vec_embeddings_staging";
	readonly embeddings: "embeddings" | "embeddings_staging";
}

export function activeVectorProjectionTable(db: {
	prepare(sql: string): { get(...args: unknown[]): unknown };
}): "vec_embeddings" | "vec_embeddings_staging" {
	return activeVectorSearchTables(db).projection;
}
export function activeVectorSearchTables(db: {
	prepare(sql: string): { get(...args: unknown[]): unknown };
}): VectorSearchTables {
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='embedding_index_state'").get())
		return pure("index_profile.active", { row: null });
	const row = db
		.prepare("SELECT active_profile_json,state,staging_profile_json FROM embedding_index_state WHERE id=1")
		.get();
	if (row == null) return pure("index_profile.active", { row: null });
	if (typeof row !== "object") throw new Error("invalid_embedding_index_state");
	return pure("index_profile.active", {
		row: {
			activeProfileJson: Reflect.get(row, "active_profile_json"),
			state: Reflect.get(row, "state"),
			stagingProfileJson: Reflect.get(row, "staging_profile_json"),
		},
	});
}
const PROMPT_ENTITY_MAX_TEXT_BYTES = 256;

const PROMPT_ENTITY_ELIGIBLE = `COALESCE(e.status, 'active') = 'active'
		   AND LOWER(e.entity_type) IN ('person', 'project')
		   AND TYPEOF(e.id) = 'text'
		   AND TYPEOF(e.name) = 'text'
		   AND LENGTH(CAST(e.id AS BLOB)) <= ${PROMPT_ENTITY_MAX_TEXT_BYTES}
		   AND LENGTH(CAST(e.name AS BLOB)) <= ${PROMPT_ENTITY_MAX_TEXT_BYTES}`;

const promptEntityCounts = (
	global: boolean,
) => `${global ? "CAST(COALESCE(e.mentions, 0) AS INTEGER)" : "0"} AS mentions,
		   CAST(COALESCE(e.pinned, 0) AS INTEGER) AS pinned`;

const promptEntityNames = (scope: string, global: boolean) => `SELECT
		   e.rowid AS cursor,
		   e.id AS entity_id,
		   e.name AS entity_name,
		   COALESCE(e.entity_type, 'unknown') AS entity_type,
		   COALESCE(e.canonical_name, LOWER(e.name)) AS matched_text,
		   'name' AS match_source,
		   ${promptEntityCounts(global)}
		 FROM entities e
		 WHERE e.rowid > ?${scope}
		   AND ${PROMPT_ENTITY_ELIGIBLE}
		   AND TYPEOF(COALESCE(e.canonical_name, LOWER(e.name))) = 'text'
		   AND LENGTH(CAST(COALESCE(e.canonical_name, LOWER(e.name)) AS BLOB)) <= ${PROMPT_ENTITY_MAX_TEXT_BYTES}
		 ORDER BY e.rowid
		 LIMIT ?`;

const promptEntityAliases = (scope: string, global: boolean) => `SELECT
		   a.canonical_alias AS cursor,
		   e.id AS entity_id,
		   e.name AS entity_name,
		   COALESCE(e.entity_type, 'unknown') AS entity_type,
		   a.alias AS matched_text,
		   'alias' AS match_source,
		   ${promptEntityCounts(global)}
		 FROM entity_aliases a
		 JOIN entities e ON e.id = a.entity_id AND e.agent_id = a.agent_id
		 WHERE a.status = 'active'
		   AND a.canonical_alias > ?${scope}
		   AND TYPEOF(a.canonical_alias) = 'text'
		   AND TYPEOF(a.alias) = 'text'
		   AND LENGTH(CAST(a.canonical_alias AS BLOB)) <= ${PROMPT_ENTITY_MAX_TEXT_BYTES}
		   AND LENGTH(CAST(a.alias AS BLOB)) <= ${PROMPT_ENTITY_MAX_TEXT_BYTES}
		   AND ${PROMPT_ENTITY_ELIGIBLE}
		 ORDER BY a.canonical_alias
		 LIMIT ?`;

export function promptEntityPageSql(kind: "names" | "aliases", readScope: ReadScope, predicate: string): string {
	if (!readScope) throw new Error("readScope is required for entity search");
	const global =
		readScope.reach.kind === "all" &&
		readScope.compartments === "all" &&
		readScope.projects === null &&
		readScope.inFlightUserId === undefined;
	return kind === "names" ? promptEntityNames(predicate, global) : promptEntityAliases(predicate, global);
}
