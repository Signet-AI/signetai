import { compartmentCall, pure } from "./helpers.ts";
export const FTS_BASES = [
	"memories_fts",
	"memory_hints_fts",
	"session_transcripts_fts",
	"memory_artifacts_fts",
	"entities_fts",
] as const;
export type FtsBase = (typeof FTS_BASES)[number];
export function compartment(c: number): number {
	return pure("compartments.validate_compartment", { c });
}
export function installCompartmentFts(db: object, base: FtsBase, c: number | null): void {
	compartmentCall<void>(db, "install_compartment_fts", { base, c });
}
export function rebuildBaseCompartmentFts(db: object): void {
	compartmentCall<void>(db, "rebuild_base_compartment_fts", {});
}
export function ensureCompartmentShards(db: object, c: number, dims: number): void {
	compartmentCall<void>(db, "ensure_compartment_shards", { c, dims });
}
export function compartmentFor(db: object, classificationIds: readonly string[]): number | null {
	return compartmentCall(db, "compartment_for", { ids: classificationIds });
}
export interface CompartmentWriteScope {
	readonly agentId: string;
	readonly sessionKey?: string | null;
	readonly sourceId?: string | null;
	readonly memoryId?: string | null;
	readonly parentCompartment?: number | null;
}
export function classificationsForWrite(db: object, input: CompartmentWriteScope): readonly string[] {
	return compartmentCall(db, "classifications_for_write", { input });
}
export function compartmentForWrite(db: object, input: CompartmentWriteScope): number | null {
	return compartmentCall(db, "compartment_for_write", { input });
}
export function syncEmbeddingCompartment(
	db: object,
	store: "embeddings" | "embeddings_staging",
	id: string,
	projection?: "vec_embeddings" | "vec_embeddings_staging",
	vector?: Float32Array,
	staleDimensions: "reject" | "skip" = "reject",
): number {
	return compartmentCall(db, "sync_embedding_compartment", {
		store,
		id,
		...(projection === undefined ? {} : { projection }),
		...(vector === undefined ? {} : { vector: new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength) }),
		skipStaleDimensions: staleDimensions === "skip",
	});
}
export function inheritEmbeddingCompartment(db: object, store: "embeddings" | "embeddings_staging", id: string): void {
	compartmentCall<void>(db, "inherit_embedding_compartment", { store, id });
}
export function resetVectorAdmissionProjection(db: object, base: VectorProjectionBase): void {
	compartmentCall<void>(db, "reset_vector_admission_projection", { base });
}
export function rebuildCompartmentFtsShards(db: object): void {
	compartmentCall<void>(db, "rebuild_compartment_fts_shards", {});
}
export type VectorProjectionBase = "vec_embeddings" | "vec_embeddings_staging";
export function vectorAdmissionRowsSql(
	store: "embeddings" | "embeddings_staging",
	wanted: string,
	preparingBase?: VectorProjectionBase,
): string {
	return pure("compartments.vector_admission_rows_sql", {
		store,
		wanted,
		...(preparingBase === undefined ? {} : { preparingBase }),
	});
}
export function vectorAdmissionFingerprint(alias: string): string {
	return pure("compartments.admission_fingerprint", { alias });
}
export function vectorRecallRowsSql(
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	condition: string,
): string {
	return pure("compartments.vector_recall_rows_sql", { base, store, condition });
}
export function vectorAdmissionRemoveSql(base: VectorProjectionBase, ids: string): string {
	return pure("compartments.vector_admission_remove_sql", { base, ids });
}
export function vectorAdmissionMoveSql(
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	table: string,
	wanted: string,
	generation: number,
	preparing = false,
	fallbackTable: string = base,
	vectorBytes?: number,
): string {
	return pure("compartments.vector_admission_move_sql", {
		base,
		store,
		table,
		wanted,
		generation,
		preparing,
		fallbackTable,
		...(vectorBytes === undefined ? {} : { vectorBytes }),
	});
}
export function prepareVectorAdmissionWriter(
	db: object,
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	initialize = true,
): boolean {
	return compartmentCall(db, "prepare_vector_admission_writer", { base, store, initialize });
}
export function ftsPendingRowsSql(db: object, base: FtsBase, condition: string): string {
	return compartmentCall(db, "fts_pending_rows_sql", { base, condition });
}
export function ftsSourceReady(db: object, base: FtsBase): boolean {
	return compartmentCall(db, "fts_source_ready", { base });
}
export function initializeFtsPartitionRepairs(db: object): void {
	compartmentCall<void>(db, "initialize_fts_partition_repairs", {});
}
export function installFtsAdmissionTriggers(db: object): void {
	compartmentCall<void>(db, "install_fts_admission_triggers", {});
}
export function ftsAdmissionRowsSql(
	db: object,
	base: FtsBase,
	condition: string,
	job = "NULL",
	jobsIdle = false,
): string {
	return compartmentCall(db, "fts_admission_rows_sql", { base, condition, job, jobsIdle });
}
export function compartmentColumns(db: object, table: string): Set<string> {
	return new Set(compartmentCall<readonly string[]>(db, "columns", { table }));
}
