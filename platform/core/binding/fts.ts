import { coreCall, pure } from "./index";
export interface FtsSchemaExecDb {
	exec(sql: string): void;
	prepare?(sql: string): {
		get?(...args: unknown[]): unknown;
		all?(...args: unknown[]): unknown[];
		run?(...args: unknown[]): unknown;
	};
}
export interface FtsSchemaQueryDb {
	prepare(sql: string): {
		get(...args: unknown[]): Record<string, unknown> | null | undefined;
	};
}
export const MEMORIES_FTS_TOKENIZER = "porter unicode61";
export function createMemoriesFts(db: FtsSchemaExecDb): void {
	coreCall<void>(db, "fts.create_memories_fts", {});
}
export function recreateMemoriesFtsSchema(db: FtsSchemaExecDb): void {
	coreCall<void>(db, "fts.recreate_memories_fts_schema", {});
}
export function recreateMemoriesFts(db: FtsSchemaExecDb): void {
	coreCall<void>(db, "fts.recreate_memories_fts", {});
}
export function refreshMemoriesFtsState(db: FtsSchemaExecDb): void {
	coreCall<void>(db, "fts.refresh_memories_fts_state", {});
}
export interface MemoriesFtsIntegrity {
	readonly memoryCount: number;
	readonly indexedCount: number;
	readonly hasIndexedRows: boolean;
	readonly firstMemoryIndexed: boolean;
	readonly lastMemoryIndexed: boolean;
}
export function readMemoriesFtsIntegrity(db: FtsSchemaQueryDb): MemoriesFtsIntegrity | null {
	return coreCall(db, "fts.read_memories_fts_integrity", {});
}
export function memoriesFtsIntegrityIsComplete(integrity: MemoriesFtsIntegrity): boolean {
	return pure("fts.memories_fts_integrity_is_complete", integrity);
}
export function readMemoriesFtsState(
	db: FtsSchemaQueryDb,
): { readonly memoryCount: number; readonly indexedCount: number } | null {
	return coreCall(db, "fts.read_memories_fts_state", {});
}
export function readMemoriesFtsSql(db: FtsSchemaQueryDb): string | null {
	return coreCall(db, "fts.read_memories_fts_sql", {});
}
export function readMemoriesFtsIndexRowCount(db: FtsSchemaQueryDb): number | null {
	return coreCall(db, "fts.read_memories_fts_index_row_count", {});
}
export function memoriesFtsNeedsTokenizerRepair(sql: string | null): boolean {
	return pure("fts.memories_fts_needs_tokenizer_repair", { sql });
}
export function readMemoriesFtsCanonicalRowCount(db: FtsSchemaQueryDb): number {
	return coreCall(db, "fts.read_memories_fts_canonical_row_count", {});
}
