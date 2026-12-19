import type { Connection as Database } from "@signet/core-binding";
import { ftsShardTables } from "../../src/compartment-shards";
import { type ReadScope, readScopeSql } from "../../src/read-scope";

export function admittedKeywordSearch(
	db: Database,
	query: string,
	limit: number,
	scope: ReadScope,
): Array<{ id: string; score: number }> {
	const terms = query
		.toLowerCase()
		.split(/[^\p{L}\p{N}_]+/u)
		.filter((term) => term.length > 0);
	if (terms.length === 0) return [];
	const match = terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" ");
	const predicate = readScopeSql("m", scope);
	const candidates: Array<{ id: string; raw: number }> = [];
	for (const table of ftsShardTables("memories_fts", scope, db))
		for (const row of db
			.prepare(
				`SELECT m.id,bm25(${table}) AS raw_score FROM ${table} JOIN memories m ON ${table}.rowid=m.rowid WHERE ${table} MATCH ?${predicate.sql} ORDER BY raw_score,m.id LIMIT ?`,
			)
			.all(match, ...predicate.args, limit))
			if (typeof row.id === "string" && typeof row.raw_score === "number")
				candidates.push({ id: row.id, raw: row.raw_score });
	return candidates
		.sort((a, b) => a.raw - b.raw || a.id.localeCompare(b.id))
		.slice(0, limit)
		.map((row) => ({ id: row.id, score: 1 / (1 + Math.abs(row.raw)) }));
}
