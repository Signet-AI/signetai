import {
	coreOperationMutates,
	pure,
	compartmentColumns,
	FTS_BASES,
	type FtsBase,
	compartment,
	resetVectorAdmissionProjection,
	type VectorProjectionBase,
	vectorAdmissionRowsSql,
	vectorAdmissionFingerprint,
	vectorAdmissionMoveSql,
	prepareVectorAdmissionWriter,
	ftsAdmissionRowsSql,
	ftsPendingRowsSql,
	initializeFtsPartitionRepairs,
	installFtsAdmissionTriggers,
} from "@signet/core-binding";
export {
	FTS_BASES,
	type FtsBase,
	installCompartmentFts,
	rebuildBaseCompartmentFts,
	ensureCompartmentShards,
	compartmentFor,
	type CompartmentWriteScope,
	classificationsForWrite,
	compartmentForWrite,
	syncEmbeddingCompartment,
	inheritEmbeddingCompartment,
	resetVectorAdmissionProjection,
	rebuildCompartmentFtsShards,
	type VectorProjectionBase,
	prepareVectorAdmissionWriter,
	initializeFtsPartitionRepairs,
	installFtsAdmissionTriggers,
} from "@signet/core-binding";
import { attempt } from "./attempt";
import { coreCall } from "@signet/core-binding";
import type { MigrationDb } from "@signet/core-binding";
import { readAdmissionKeySql, usesAdmissionShards, readScopeSql, type ReadScope } from "./read-scope";

type FtsSources = Readonly<Record<FtsBase, { readonly table: string; readonly columns: readonly string[] }>>;
let cachedFtsSources: FtsSources | undefined;
function ftsSources(): FtsSources {
	cachedFtsSources ??= pure("compartments.fts_sources", {});
	return cachedFtsSources;
}

export function selectShardTables(names: readonly string[], readable: readonly number[] | "all"): string[] {
	const allowed = readable === "all" ? null : new Set(readable.map(compartment));
	const bases = new Set<string>([...FTS_BASES, "vec_embeddings", "vec_embeddings_staging"]);
	return [...new Set(names)]
		.filter((name) => {
			if (bases.has(name)) return true;
			const match = /^(.*)__c([1-9][0-9]*)$/.exec(name);
			if (!match || !bases.has(match[1] ?? "")) return false;
			const value = Number(match[2]);
			return Number.isSafeInteger(value) && (allowed === null || allowed.has(value));
		})
		.sort((left, right) => {
			const l = left.split("__c"),
				r = right.split("__c");
			return (l[0] ?? "").localeCompare(r[0] ?? "") || Number(l[1] ?? 0) - Number(r[1] ?? 0);
		});
}

interface ShardCatalogueDb {
	prepare(sql: string): { all(...args: unknown[]): readonly Record<string, unknown>[] };
}

function physicalShardTables(db: ShardCatalogueDb, base: string, readable: readonly number[] | "all"): string[] {
	const names = db
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name=? OR name GLOB ?) ORDER BY name")
		.all(base, `${base}__c[0-9]*`)
		.flatMap((row) => (typeof row.name === "string" ? [row.name] : []));
	return selectShardTables(names, readable);
}
export function ftsShardTables(base: FtsBase, scope: ReadScope, db: ShardCatalogueDb): string[] {
	if (!FTS_BASES.includes(base)) throw new Error("Invalid FTS base");
	if (usesAdmissionShards(scope)) return admittedFtsShardTables(db, base, scope);
	return physicalShardTables(db, base, scope.compartments);
}
export function vecShardTables(
	compartments: readonly number[] | "all",
	db: ShardCatalogueDb,
	base: "vec_embeddings" | "vec_embeddings_staging" = "vec_embeddings",
): string[] {
	return physicalShardTables(db, base, compartments);
}

interface ShardSchema {
	version: unknown;
	tables: Map<string, string>;
}
const shardSchemas = new WeakMap<Pick<MigrationDb, "prepare">, ShardSchema>();
function shardSchema(db: Pick<MigrationDb, "prepare">): ShardSchema {
	const version = db.prepare("PRAGMA schema_version").get()?.schema_version;
	const hit = shardSchemas.get(db);
	if (hit?.version === version) return hit;
	const tables = new Map<string, string>();
	for (const row of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table'").all())
		if (typeof row.name === "string" && typeof row.sql === "string") tables.set(row.name, row.sql);
	const schema = { version, tables };
	shardSchemas.set(db, schema);
	return schema;
}
type CachedStatement = ReturnType<MigrationDb["prepare"]>;
const CACHED_STATEMENT_LIMIT = 64;
const cachedStatements = new WeakMap<Pick<MigrationDb, "prepare">, Map<string, CachedStatement>>();
export function cachedStatement(db: Pick<MigrationDb, "prepare">, sql: string): CachedStatement {
	let statements = cachedStatements.get(db);
	if (!statements) {
		statements = new Map();
		cachedStatements.set(db, statements);
	}
	const cached = statements.get(sql);
	statements.delete(sql);
	const hit = cached && !ftsFinalized(cached) ? cached : undefined;
	const statement = hit ?? db.prepare(sql);
	statements.set(sql, statement);
	for (const [key, evicted] of statements) {
		if (statements.size <= CACHED_STATEMENT_LIMIT) break;
		statements.delete(key);
		evicted.finalize?.();
	}
	return statement;
}
function execCached(db: Pick<MigrationDb, "prepare">, sql: string): void {
	for (const statement of sql.split(";")) if (statement.trim()) cachedStatement(db, statement.trim()).run();
}

export function resetCompartmentVectorShards(db: MigrationDb, base: string): void {
	if (base !== "vec_embeddings" && base !== "vec_embeddings_staging") throw new Error("Invalid vector base");
	coreCall(db, "shards.reset_vector_shards", { projection: base });
}
export function deleteCompartmentVectors(db: MigrationDb, ids: readonly string[]): void {
	coreCall(db, "shards.delete_vectors", { ids });
}

export function missingCompartmentVectorSql(db: MigrationDb, base: string, alias: string): string {
	return coreCall(db, "shards.missing_vector_predicate", { base, alias });
}
export function missingCompartmentVectorPredicate(
	base: string,
	alias: string,
	schema: { readonly compartmentColumn: boolean; readonly shards: readonly string[] },
): string {
	if (!/^vec_embeddings(?:_staging)?(?:_rowids)?$/.test(base) || !/^\w+$/.test(alias))
		throw new Error("Invalid vector lookup");
	const missing = `NOT EXISTS(SELECT 1 FROM ${base} WHERE id=${alias}.id)`;
	if (!schema.compartmentColumn) return missing;
	const root = base.replace(/_rowids$/, "");
	const shards = schema.shards.flatMap((name) => {
		if (!name.startsWith(`${root}__c`) || !/^vec_embeddings(?:_staging)?__c[1-9][0-9]*$/.test(name)) return [];
		const c = Number(name.split("__c")[1]);
		return Number.isSafeInteger(c) ? [{ name, c }] : [];
	});
	const conditions = [`(${alias}.compartment_id IS NULL AND ${missing})`];
	for (const shard of shards)
		conditions.push(
			`(${alias}.compartment_id=${shard.c} AND NOT EXISTS(SELECT 1 FROM ${shard.name} WHERE id=${alias}.id))`,
		);
	conditions.push(
		`(${alias}.compartment_id IS NOT NULL${shards.length ? ` AND ${alias}.compartment_id NOT IN (${shards.map((s) => s.c).join(",")})` : ""})`,
	);
	return `(${conditions.join(" OR ")})`;
}

export function vectorShardSwapStatements(names: readonly string[], active: string, staging: string): string[] {
	if (
		!["vec_embeddings", "vec_embeddings_staging"].includes(active) ||
		!["vec_embeddings", "vec_embeddings_staging"].includes(staging) ||
		active === staging
	)
		throw new Error("invalid_projection_slots");
	const existing = new Set(names.filter((n) => /^vec_embeddings(?:_staging)?__c[1-9][0-9]*$/.test(n)));
	const ids = [...new Set([...existing].map((n) => Number(n.split("__c")[1])))].sort((a, b) => a - b);
	const statements: string[] = [];
	for (const c of ids) {
		const old = `${active}__c${c}`,
			next = `${staging}__c${c}`,
			temp = `vec_embeddings_swap__c${c}`;
		if (existing.has(old)) statements.push(`ALTER TABLE ${old} RENAME TO ${temp}`);
		if (existing.has(next) && next !== `vec_embeddings__c${c}`)
			statements.push(`ALTER TABLE ${next} RENAME TO vec_embeddings__c${c}`);
		if (existing.has(old)) statements.push(`ALTER TABLE ${temp} RENAME TO vec_embeddings_staging__c${c}`);
	}
	return statements;
}

export function bindVectorAdmissionWriters(
	db: MigrationDb,
	selection?: { readonly projection: VectorProjectionBase; readonly embeddings: "embeddings" | "embeddings_staging" },
	initialize = true,
): void {
	coreCall(db, "shards.bind_vector_writers", {
		selection: selection === undefined ? null : [selection.projection, selection.embeddings],
		initialize,
	});
}

export class VectorAdmissionLimitError extends Error {}
export function admittedVectorPartitions(
	db: Pick<MigrationDb, "prepare">,
	base: VectorProjectionBase,
	scope: ReadScope,
	store?: "embeddings" | "embeddings_staging",
): { table: string; ids: number[]; groups: number[][]; sizes: ReadonlyMap<number, number> } | undefined {
	if (!shardSchema(db).tables.has("vector_shard_repairs")) return undefined;
	const state = db
		.prepare(
			"SELECT phase,store,source_root,job_id,active_slot,active_generation FROM vector_shard_repairs WHERE projection=?",
		)
		.get(base);
	if (
		!state ||
		typeof state.active_generation !== "number" ||
		state.active_generation < 1 ||
		(state.phase !== "ready" && state.job_id === null)
	)
		throw new VectorAdmissionLimitError("vector_shard_repair_pending");
	if (
		store !== undefined &&
		(state.store !== store ||
			state.source_root !==
				db.prepare("SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'").get(store)?.rootpage)
	)
		throw new VectorAdmissionLimitError("vector_shard_repair_pending");
	const table = `${base}__admission_${state.active_slot === 1 ? 1 : 0}`;
	if (!shardSchema(db).tables.has(table)) throw new VectorAdmissionLimitError("vector_shard_repair_pending");
	const parent = readScopeSql("k", scope, { inFlightJobs: "in_flight_jobs" });
	const child = readScopeSql(
		"k",
		{ ...scope, projects: null, reach: scope.reach.kind === "own" ? scope.reach : { kind: "all" } },
		{ visibility: null, compartment: "embedding_compartment_id", inFlightJobs: "in_flight_jobs" },
	);
	const rows = db
		.prepare(
			`SELECT k.id,k.row_count,${readAdmissionKeySql("k")} admission_key FROM vector_shard_keys k WHERE k.projection=? AND k.generation<=? AND k.retired_generation IS NULL AND k.row_count>0${parent.sql}${child.sql} ORDER BY k.id LIMIT 4097`,
		)
		.all(base, state.active_generation, ...parent.args, ...child.args);
	if (rows.length > 4096) throw new VectorAdmissionLimitError("vector_shard_fanout_limit");
	const groups = new Map<string, number[]>();
	const sizes = new Map<number, number>();
	for (const row of rows) {
		if (
			typeof row.id !== "number" ||
			!Number.isSafeInteger(row.id) ||
			typeof row.row_count !== "number" ||
			!Number.isSafeInteger(row.row_count) ||
			row.row_count < 1 ||
			typeof row.admission_key !== "string"
		)
			throw new Error("invalid_vector_admission_key");
		sizes.set(row.id, row.row_count);
		const group = groups.get(row.admission_key) ?? [];
		group.push(row.id);
		groups.set(row.admission_key, group);
	}
	return {
		table,
		ids: rows.flatMap((row) => (typeof row.id === "number" ? [row.id] : [])),
		groups: [...groups.values()],
		sizes,
	};
}

export function beginVectorAdmissionRepairInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	jobId: string | null = null,
): void {
	if (jobId === null) throw new Error("workspace vector repair uses index.admissionRepairStep");
	coreCall(db, "shards.vector_begin", { projection: base, store, jobId });
}
export function stepVectorAdmissionRepairInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	limit = 100,
	_deadline?: number,
): { phase: string; updated: number } {
	return coreCall(db, "shards.vector_step", { projection: base, limit });
}
export function cancelVectorAdmissionRepairInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	jobId: string,
): { phase: "cancelling" | "ready"; updated: number } {
	return {
		phase: coreCall<boolean>(db, "shards.vector_cancel", { projection: base, jobId }) ? "ready" : "cancelling",
		updated: 0,
	};
}

export function publishVectorAdmissionRepairInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	jobId: string | null = null,
): void {
	if (jobId === null) throw new Error("workspace vector repair uses index.admissionRepairStep");
	coreCall(db, "shards.vector_publish", { projection: base, jobId });
}

export function vectorAdmissionProjectionReady(
	db: MigrationDb,
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
): boolean {
	return coreCall(db, "shards.vector_ready", { projection: base, store });
}

const FTS_STATEMENT_CACHE = 128;
function ftsPartitionTable(base: FtsBase, id: number): string {
	if (!Number.isSafeInteger(id) || id < 1) throw new Error("invalid_fts_admission_key");
	return `${base}__admission_${id}`;
}
function ftsColumns(db: MigrationDb, table: string): Set<string> {
	return compartmentColumns(db, table);
}

export function admittedFtsShardTables(db: ShardCatalogueDb, base: FtsBase, requestedScope: ReadScope): string[] {
	const scope =
		base !== "memories_fts" &&
		base !== "memory_hints_fts" &&
		(requestedScope.reach.kind === "shared" || requestedScope.reach.kind === "group")
			? { ...requestedScope, reach: { kind: "own" as const, agentId: requestedScope.reach.agentId } }
			: requestedScope;
	const state = db.prepare("SELECT active_generation FROM fts_shard_repairs WHERE base=?").all(base)[0];
	if (typeof state?.active_generation !== "number" || state.active_generation < 1)
		throw new Error("fts_shard_repair_pending");
	const parent = readScopeSql("k", scope, { inFlightJobs: "in_flight_jobs" });
	const child = readScopeSql(
		"k",
		{ ...scope, projects: null, reach: scope.reach.kind === "own" ? scope.reach : { kind: "all" } },
		{ visibility: null, compartment: "embedding_compartment_id", inFlightJobs: "in_flight_jobs" },
	);
	if (
		db
			.prepare(`SELECT 1 FROM fts_shard_pending k WHERE k.base=?${parent.sql}${child.sql} LIMIT 1`)
			.all(base, ...parent.args, ...child.args).length
	)
		throw new Error("fts_shard_repair_pending");
	const rows = db
		.prepare(
			`SELECT k.id,${readAdmissionKeySql("k")} admission_key FROM fts_shard_keys k WHERE k.base=? AND k.generation<=? AND k.retired_generation IS NULL AND k.row_count>0${parent.sql}${child.sql} ORDER BY k.id LIMIT 4097`,
		)
		.all(base, state.active_generation, ...parent.args, ...child.args);
	if (rows.length > 4096) throw new Error("fts_shard_fanout_limit");
	return rows.map((row) => {
		if (typeof row.id !== "number" || typeof row.admission_key !== "string")
			throw new Error("invalid_fts_admission_key");
		return ftsPartitionTable(base, row.id);
	});
}
type FtsStatement = ReturnType<MigrationDb["prepare"]>;
export interface FtsWriteStatementOwner {
	readonly compile: (sql: string) => FtsStatement;
	readonly lend: (statement: { readonly isFinalized?: boolean; finalize?(): void }) => void;
}
const ftsCompilers = new WeakMap<Pick<MigrationDb, "prepare">, (sql: string) => FtsStatement>();
const ftsStatements = new WeakMap<Pick<MigrationDb, "prepare">, Map<string, FtsStatement>>();
function ftsFinalized(statement: FtsStatement): boolean {
	return "isFinalized" in statement && statement.isFinalized === true;
}
function cacheFtsStatement(statements: Map<string, FtsStatement>, sql: string, statement: FtsStatement): void {
	statements.set(sql, statement);
	for (const [stale, evicted] of statements) {
		if (statements.size <= FTS_STATEMENT_CACHE) break;
		statements.delete(stale);
		if (!ftsFinalized(evicted)) evicted.finalize?.();
	}
}
function finalizeFtsStatements(statements: Map<string, FtsStatement> | undefined): void {
	if (!statements) return;
	for (const statement of statements.values()) if (!ftsFinalized(statement)) statement.finalize?.();
	statements.clear();
}
const RETAINED_BINDING_BYTES = 64 * 1024;
function bindingBytes(values: readonly unknown[]): number {
	let total = 0;
	for (const value of values) {
		if (typeof value === "string")
			total += value.length > RETAINED_BINDING_BYTES ? value.length : Buffer.byteLength(value);
		else if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) total += value.byteLength;
		else if (typeof value === "object" && value !== null) total += bindingBytes(Object.values(value));
		else total += 8;
		if (total > RETAINED_BINDING_BYTES) return total;
	}
	return total;
}
function releaseLargeBinding(
	statements: Map<string, FtsStatement>,
	sql: string,
	statement: FtsStatement,
	args: readonly unknown[],
): void {
	if (bindingBytes(args) <= RETAINED_BINDING_BYTES) return;
	if (statements.get(sql) === statement) statements.delete(sql);
	if (!ftsFinalized(statement)) statement.finalize?.();
}
function ftsStatement(db: Pick<MigrationDb, "prepare">, sql: string): FtsStatement {
	let statements = ftsStatements.get(db);
	if (!statements) {
		statements = new Map();
		ftsStatements.set(db, statements);
	}
	const cached = statements.get(sql);
	statements.delete(sql);
	if (cached && !ftsFinalized(cached)) {
		statements.set(sql, cached);
		return cached;
	}
	const compiled = ftsCompilers.get(db)?.(sql) ?? db.prepare(sql);
	const cache = statements;
	const statement: FtsStatement = new Proxy(compiled, {
		get(target, method) {
			const value = Reflect.get(target, method);
			if (typeof value !== "function") return value;
			if (method === "run" || method === "get" || method === "all" || method === "values")
				return (...args: unknown[]) => {
					try {
						return Reflect.apply(value, target, args);
					} finally {
						releaseLargeBinding(cache, sql, statement, args);
					}
				};
			return value.bind(target);
		},
	});
	cacheFtsStatement(statements, sql, statement);
	return statement;
}
function removeFtsMember(db: MigrationDb, base: FtsBase, generation: number, rowid: number): void {
	const old = ftsStatement(
		db,
		"SELECT partition_id FROM fts_shard_members WHERE base=? AND generation=? AND rowid=?",
	).get(base, generation, rowid);
	if (typeof old?.partition_id !== "number") return;
	ftsStatement(db, `DELETE FROM ${ftsPartitionTable(base, old.partition_id)} WHERE rowid=?`).run(rowid);
	ftsStatement(db, "DELETE FROM fts_shard_members WHERE base=? AND generation=? AND rowid=?").run(
		base,
		generation,
		rowid,
	);
	ftsStatement(db, "UPDATE fts_shard_keys SET row_count=row_count-1 WHERE id=?").run(old.partition_id);
}
function moveFtsMember(db: MigrationDb, base: FtsBase, generation: number, rowid: number, preparing: boolean): void {
	removeFtsMember(db, base, generation, rowid);
	const jobsIdle =
		ftsColumns(db, "org_jobs").has("kind") &&
		!ftsStatement(db, "SELECT 1 FROM org_jobs WHERE kind IN ('classify','classify-preparing') LIMIT 1").get();
	const sql = ftsAdmissionRowsSql(db, base, "r.rowid=?", preparing ? "_fts_build.job_id" : "NULL", jobsIdle);
	const row = ftsStatement(db, `SELECT r.*,${vectorAdmissionFingerprint("r")} fingerprint FROM (${sql}) r`).get(rowid);
	if (!row) return;
	if (typeof row.fingerprint !== "string") throw new Error("invalid_fts_admission_key");
	let key = ftsStatement(
		db,
		preparing
			? "SELECT id,generation FROM fts_shard_keys WHERE base=? AND generation=? AND fingerprint=?"
			: "SELECT id,generation FROM fts_shard_keys WHERE base=? AND generation<=? AND fingerprint=? AND retired_generation IS NULL ORDER BY generation LIMIT 1",
	).get(base, generation, row.fingerprint);
	if (!key) {
		ftsStatement(
			db,
			"INSERT INTO fts_shard_keys(base,generation,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) VALUES(?,?,?,?,?,?,?,?,?)",
		).run(
			base,
			generation,
			row.fingerprint,
			row.agent_id,
			row.visibility,
			row.project,
			row.compartment_id,
			row.embedding_compartment_id,
			row.in_flight_jobs,
		);
		key = ftsStatement(
			db,
			"SELECT id,generation FROM fts_shard_keys WHERE base=? AND generation=? AND fingerprint=?",
		).get(base, generation, row.fingerprint);
		if (typeof key?.id !== "number") throw new Error("invalid_fts_admission_key");
		const schema = ftsStatement(db, "SELECT sql FROM sqlite_master WHERE name=?").get(base)?.sql;
		if (typeof schema !== "string") throw new Error("fts_schema_missing");
		db.exec(
			schema
				.replace(
					/CREATE VIRTUAL TABLE\s+(?:IF NOT EXISTS\s+)?["`[]?\w+["`\]]?/i,
					`CREATE VIRTUAL TABLE ${ftsPartitionTable(base, key.id)}`,
				)
				.replace(/,\s*content(?:_rowid)?\s*=\s*'[^']*'/gi, ""),
		);
	}
	if (typeof key.id !== "number") throw new Error("invalid_fts_admission_key");
	const columns = ftsSources()[base].columns;
	ftsStatement(
		db,
		`INSERT INTO ${ftsPartitionTable(base, key.id)}(rowid,${columns.join(",")}) VALUES(?,${columns.map(() => "?").join(",")})`,
	).run(rowid, ...columns.map((column) => row[column]));
	ftsStatement(db, "INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES(?,?,?,?)").run(
		base,
		key.generation,
		rowid,
		key.id,
	);
	ftsStatement(db, "UPDATE fts_shard_keys SET row_count=row_count+1 WHERE id=?").run(key.id);
}

const ftsDuplicateScanMarker = (base: FtsBase) => `${base}:duplicate_scan`;

function scanFtsDuplicateMembersInTx(db: MigrationDb, base: FtsBase, limit: number, deadline: number): number {
	const marker = db
		.prepare("SELECT phase,cursor FROM fts_shard_repairs WHERE base=?")
		.get(ftsDuplicateScanMarker(base));
	if (marker?.phase === "complete") return 0;
	let cursor = marker?.cursor ?? 0;
	if (typeof cursor !== "number") throw new Error("invalid_fts_duplicate_scan_cursor");
	const rows = db
		.prepare("SELECT DISTINCT rowid FROM fts_shard_members WHERE base=? AND rowid>? ORDER BY rowid LIMIT ?")
		.all(base, cursor, limit);
	let updated = 0;
	for (const row of rows) {
		if (performance.now() >= deadline) break;
		if (typeof row.rowid !== "number") throw new Error("invalid_fts_dirty_row");
		const live = db
			.prepare(
				"SELECT m.partition_id FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id JOIN fts_shard_repairs r ON r.base=m.base WHERE m.base=? AND m.rowid=? AND k.retired_generation IS NULL AND m.generation<=r.active_generation LIMIT 2",
			)
			.all(base, row.rowid);
		if (live.length > 1) {
			db.exec(
				`INSERT OR IGNORE INTO fts_shard_dirty(base,rowid) VALUES('${base}',${row.rowid});${ftsPendingRowsSql(db, base, `r.rowid=${row.rowid}`)}`,
			);
		}
		cursor = row.rowid;
		updated++;
	}
	db.prepare(
		"INSERT INTO fts_shard_repairs(base,phase,cursor) VALUES(?,?,?) ON CONFLICT(base) DO UPDATE SET phase=excluded.phase,cursor=excluded.cursor",
	).run(ftsDuplicateScanMarker(base), updated === rows.length && rows.length < limit ? "complete" : "scanning", cursor);
	return updated;
}

export function prepareFtsAdmissionWriter(db: MigrationDb): void {
	coreCall(db, "shards.fts_prepare_writer", {});
}
export function synchronizeFtsAdmissionWritesInTx(db: MigrationDb): number {
	return coreCall(db, "shards.fts_synchronize", {});
}
function cleanupFtsAdmissionInTx(
	db: MigrationDb,
	base: FtsBase,
	limit = 100,
	deadline = performance.now() + 100,
	agentId?: string,
): number {
	let updated = 0;
	while (updated < limit && performance.now() < deadline) {
		const key = db
			.prepare(
				`SELECT id FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL${agentId === undefined ? "" : " AND agent_id=?"} ORDER BY ${agentId === undefined ? "retired_generation,id" : "id"} LIMIT 1`,
			)
			.get(base, ...(agentId === undefined ? [] : [agentId]));
		if (!key) break;
		if (typeof key.id !== "number") throw new Error("invalid_fts_admission_key");
		const rows = db
			.prepare("SELECT generation,rowid FROM fts_shard_members WHERE partition_id=? ORDER BY rowid LIMIT ?")
			.all(key.id, limit - updated);
		if (!rows.length) {
			db.exec(`DROP TABLE ${ftsPartitionTable(base, key.id)}`);
			db.prepare("DELETE FROM fts_shard_repair_partitions WHERE base=? AND partition_id=?").run(base, key.id);
			db.prepare("DELETE FROM fts_shard_keys WHERE id=?").run(key.id);
			updated++;
		}
		for (const row of rows) {
			if (performance.now() >= deadline) return updated;
			if (typeof row.generation !== "number" || typeof row.rowid !== "number")
				throw new Error("invalid_fts_admission_key");
			removeFtsMember(db, base, row.generation, row.rowid);
			updated++;
		}
	}
	return updated;
}
export function purgeFtsAgentPartitionsInTx(db: MigrationDb, agentId: string): number {
	return coreCall(db, "shards.fts_purge_agent", { base: "memories_fts", agentId });
}
export function beginFtsAdmissionRepairInTx(db: MigrationDb, base: FtsBase, jobId: string | null = null): void {
	const state = db
		.prepare("SELECT phase,last_generation,building_generation,job_id FROM fts_shard_repairs WHERE base=?")
		.get(base);
	if (!state || typeof state.last_generation !== "number") throw new Error("fts_repair_marker_missing");
	if (state.building_generation !== null) {
		if (state.job_id === jobId) return;
		throw new Error("fts_repair_busy");
	}
	db.prepare(
		"UPDATE fts_shard_repairs SET phase=?,last_generation=last_generation+1,building_generation=last_generation+1,cursor=0,partition_cursor=0,job_id=? WHERE base=?",
	).run(jobId === null ? "copying" : "enroll", jobId, base);
}
function ftsRepairPage(
	db: MigrationDb,
	base: FtsBase,
	state: Record<string, unknown>,
	limit: number,
): { rows: Record<string, unknown>[]; partition: number | null } {
	if (state.job_id === null)
		return {
			rows: db
				.prepare(`SELECT rowid FROM ${ftsSources()[base].table} WHERE rowid>? ORDER BY rowid LIMIT ?`)
				.all(state.cursor, limit),
			partition: null,
		};
	const partition = db
		.prepare(
			"SELECT partition_id FROM fts_shard_repair_partitions WHERE base=? AND generation=? AND partition_id>=? ORDER BY partition_id LIMIT 1",
		)
		.get(base, state.building_generation, state.partition_cursor)?.partition_id;
	if (partition === undefined) return { rows: [], partition: null };
	if (typeof partition !== "number") throw new Error("invalid_fts_repair_cursor");
	return {
		rows: db
			.prepare("SELECT rowid FROM fts_shard_members WHERE partition_id=? AND rowid>? ORDER BY rowid LIMIT ?")
			.all(partition, partition === state.partition_cursor ? state.cursor : 0, limit),
		partition,
	};
}
export function stepFtsAdmissionRepairInTx(
	db: MigrationDb,
	base: FtsBase,
	limit = 100,
	deadline = performance.now() + 100,
): { phase: string; updated: number } {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("fts_repair_admission_limit");
	const state = db.prepare("SELECT * FROM fts_shard_repairs WHERE base=?").get(base);
	if (
		!state ||
		typeof state.building_generation !== "number" ||
		typeof state.cursor !== "number" ||
		typeof state.partition_cursor !== "number"
	)
		throw new Error("invalid_fts_repair_state");
	if (state.phase === "prepared") return { phase: "prepared", updated: 0 };
	if (state.phase === "enroll") {
		const agent = db
			.prepare("SELECT json_extract(params_json,'$.target.agentId') agent_id FROM org_jobs WHERE id=?")
			.get(state.job_id)?.agent_id;
		if (typeof agent !== "string") throw new Error("invalid_fts_repair_job");
		const partition = db
			.prepare(
				"SELECT id FROM fts_shard_keys WHERE base=? AND agent_id=? AND id>=? AND retired_generation IS NULL AND generation<=? AND row_count>0 ORDER BY id LIMIT 1",
			)
			.get(base, agent, state.partition_cursor, state.active_generation)?.id;
		if (partition === undefined) {
			db.prepare("UPDATE fts_shard_repairs SET phase='copying',cursor=0,partition_cursor=0 WHERE base=?").run(base);
			return { phase: "copying", updated: 0 };
		}
		if (typeof partition !== "number") throw new Error("invalid_fts_repair_cursor");
		const rows = db
			.prepare("SELECT rowid FROM fts_shard_members WHERE partition_id=? AND rowid>? ORDER BY rowid LIMIT ?")
			.all(partition, partition === state.partition_cursor ? state.cursor : 0, limit);
		let updated = 0,
			cursor = partition === state.partition_cursor ? state.cursor : 0,
			affected = false;
		for (const row of rows) {
			if (updated > 0 && performance.now() >= deadline) break;
			if (typeof row.rowid !== "number") throw new Error("invalid_fts_repair_cursor");
			const candidate = db
				.prepare(`SELECT r.in_flight_jobs FROM (${ftsAdmissionRowsSql(db, base, "r.rowid=?", "_fts_build.job_id")}) r`)
				.get(row.rowid)?.in_flight_jobs;
			cursor = row.rowid;
			updated++;
			const jobs: unknown = typeof candidate === "string" ? JSON.parse(candidate) : [];
			if (Array.isArray(jobs) && jobs.includes(state.job_id)) {
				affected = true;
				break;
			}
		}
		if (affected)
			db.prepare("INSERT OR IGNORE INTO fts_shard_repair_partitions(base,generation,partition_id) VALUES(?,?,?)").run(
				base,
				state.building_generation,
				partition,
			);
		const done = affected || (updated === rows.length && rows.length < limit);
		db.prepare("UPDATE fts_shard_repairs SET partition_cursor=?,cursor=? WHERE base=?").run(
			done ? partition + 1 : partition,
			done ? 0 : cursor,
			base,
		);
		return { phase: "enroll", updated };
	}
	if (state.phase !== "copying" && state.phase !== "verify") throw new Error("invalid_fts_repair_phase");
	const page = ftsRepairPage(db, base, state, limit);
	let updated = 0,
		cursor = state.cursor;
	for (const row of page.rows) {
		if (updated > 0 && performance.now() >= deadline) break;
		if (typeof row.rowid !== "number") throw new Error("invalid_fts_repair_cursor");
		cursor = row.rowid;
		updated++;
		if (state.phase === "copying") moveFtsMember(db, base, state.building_generation, row.rowid, true);
		else {
			const expected = cachedStatement(
				db,
				`SELECT r.*,${vectorAdmissionFingerprint("r")} fingerprint FROM (${ftsAdmissionRowsSql(db, base, "r.rowid=?", "_fts_build.job_id")}) r`,
			).get(row.rowid);
			const actual = cachedStatement(
				db,
				"SELECT k.id,k.fingerprint FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND m.generation=? AND m.rowid=?",
			).get(base, state.building_generation, row.rowid);
			if (
				expected &&
				(actual?.fingerprint !== expected.fingerprint ||
					typeof actual.id !== "number" ||
					!cachedStatement(db, `SELECT 1 FROM ${ftsPartitionTable(base, actual.id)}_docsize WHERE id=?`).get(row.rowid))
			)
				throw new Error("fts_repair_verification_failed");
			if (expected && typeof actual?.id === "number") {
				const columns = ftsSources()[base].columns;
				const indexed = cachedStatement(
					db,
					`SELECT ${columns.join(",")} FROM ${ftsPartitionTable(base, actual.id)} WHERE rowid=?`,
				).get(row.rowid);
				if (!indexed || columns.some((column) => indexed[column] !== expected[column]))
					throw new Error("fts_repair_verification_failed");
			}
		}
	}
	let phase = state.phase;
	const done = updated === page.rows.length && page.rows.length < limit;
	let partition = page.partition;
	if (state.job_id !== null && partition !== null && done) {
		partition++;
		cursor = 0;
	}
	if (done && (state.job_id === null || partition === null)) {
		phase = state.phase === "copying" ? "verify" : "prepared";
		cursor = 0;
		partition = 0;
	}
	db.prepare("UPDATE fts_shard_repairs SET phase=?,cursor=?,partition_cursor=? WHERE base=?").run(
		phase,
		cursor,
		partition ?? 0,
		base,
	);
	return { phase, updated };
}
export function publishFtsAdmissionRepairInTx(db: MigrationDb, base: FtsBase, jobId: string | null = null): void {
	const state = db.prepare("SELECT phase,job_id,building_generation FROM fts_shard_repairs WHERE base=?").get(base);
	if (state?.phase !== "prepared" || state.job_id !== jobId || typeof state.building_generation !== "number")
		throw new Error("fts_repair_not_prepared");
	if (ftsDirtyFor(db, base, jobId === null ? undefined : ftsJobAgent(db, jobId)))
		throw new Error("fts_repair_changed_after_verification");
	db.prepare(
		"UPDATE fts_shard_keys SET retired_generation=? WHERE base=? AND generation<? AND retired_generation IS NULL AND (? IS NULL OR id IN(SELECT partition_id FROM fts_shard_repair_partitions WHERE base=? AND generation=?))",
	).run(state.building_generation, base, state.building_generation, jobId, base, state.building_generation);
	db.prepare(
		"UPDATE fts_shard_repairs SET phase='ready',active_generation=building_generation,building_generation=NULL,job_id=NULL,cursor=0,partition_cursor=0 WHERE base=?",
	).run(base);
}
function ftsJobAgent(db: MigrationDb, jobId: string): string {
	const agent = db
		.prepare("SELECT json_extract(params_json,'$.target.agentId') agent_id FROM org_jobs WHERE id=?")
		.get(jobId)?.agent_id;
	if (typeof agent !== "string") throw new Error("invalid_fts_repair_job");
	return agent;
}
function ftsDirtyFor(db: MigrationDb, base: FtsBase, agentId?: string): boolean {
	return Boolean(
		agentId === undefined
			? db.prepare("SELECT 1 FROM fts_shard_dirty WHERE base=? LIMIT 1").get(base)
			: db.prepare("SELECT 1 FROM fts_shard_pending_rows WHERE base=? AND agent_id=? LIMIT 1").get(base, agentId),
	);
}
export function hasPendingFtsAdmissionRepair(db: MigrationDb, base: FtsBase, agentId?: string): boolean {
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_repairs'").get()) return false;
	return coreCall(db, "shards.fts_has_pending", { base, agentId: agentId ?? null });
}
export function repairFtsAdmissionStepInTx(
	db: MigrationDb,
	base: FtsBase,
	limit = 100,
	_deadline?: number,
	agentId?: string,
): { phase: string; updated: number } {
	return coreCall(db, "shards.fts_repair_step", { base, limit, agentId: agentId ?? null });
}
export function prepareFtsAdmissionFenceInTx(
	db: MigrationDb,
	jobId: string,
	limit: number,
	_deadline?: number,
): { prepared: boolean; updated: number } {
	return coreCall(db, "shards.fts_prepare_fence", { jobId, limit });
}
export function publishFtsAdmissionFenceInTx(db: MigrationDb, jobId: string): void {
	coreCall(db, "shards.fts_publish_fence", { jobId });
}
export function cancelFtsAdmissionFenceInTx(db: MigrationDb, jobId: string): boolean {
	return coreCall(db, "shards.fts_cancel_fence", { jobId });
}
const ftsSynchronizedConnections = new WeakSet<MigrationDb>();
function loadCurrentSchema(db: MigrationDb): void {
	const statement = db.prepare("SELECT 1 FROM main.sqlite_schema LIMIT 0");
	try {
		statement.get();
	} finally {
		statement.finalize?.();
	}
}
export function withFtsAdmissionWrites<T extends MigrationDb>(db: T, owner?: FtsWriteStatementOwner): T {
	if (ftsSynchronizedConnections.has(db)) return db;
	if (
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_repairs'").get() ||
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_pending'").get()
	)
		return db;
	prepareFtsAdmissionWriter(db);
	const own = owner?.compile ?? ((sql: string) => db.prepare(sql));
	const lend = owner?.lend ?? (() => undefined);
	ftsCompilers.set(db, own);
	let inside = false;
	const synchronized = <R>(run: () => R): R => {
		if (inside) return run();
		inside = true;
		db.exec("SAVEPOINT fts_admission_write");
		try {
			const result = run();
			synchronizeFtsAdmissionWritesInTx(db);
			db.exec("RELEASE fts_admission_write");
			return result;
		} catch (error) {
			attempt(() => db.exec("ROLLBACK TO fts_admission_write;RELEASE fts_admission_write"));
			throw error;
		} finally {
			inside = false;
		}
	};
	const writes = (sql: string) =>
		/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE\b[\s\S]*?\bSET|DELETE\s+FROM)\b/i.test(sql);
	const compiled = new Map<string, FtsStatement>();
	const unbound = (statement: FtsStatement, args: readonly unknown[]) =>
		args.length === 0 && "paramsCount" in statement && typeof statement.paramsCount === "number"
			? statement.paramsCount > 0
			: false;
	const compile = (sql: string): FtsStatement => {
		loadCurrentSchema(db);
		const cached = compiled.get(sql);
		compiled.delete(sql);
		if (cached && !ftsFinalized(cached)) {
			compiled.set(sql, cached);
			return cached;
		}
		const statement = own(sql);
		cacheFtsStatement(compiled, sql, statement);
		return statement;
	};
	const execute = (statement: FtsStatement, method: string, args: unknown[]): unknown => {
		const call = Reflect.get(statement, method);
		if (method !== "iterate") return synchronized(() => Reflect.apply(call, statement, args));
		return synchronized(() => Array.from<unknown>(Reflect.apply(call, statement, args)))[Symbol.iterator]();
	};
	const executeCached = (sql: string, statement: FtsStatement, method: string, args: unknown[]): unknown => {
		try {
			return execute(statement, method, args);
		} finally {
			releaseLargeBinding(compiled, sql, statement, args);
		}
	};
	const dedicatedStatement = (statement: FtsStatement): FtsStatement => {
		const wrapped: FtsStatement = new Proxy(statement, {
			get(statement, method) {
				const value = Reflect.get(statement, method);
				if (typeof value !== "function") return value;
				if (method === "run" || method === "get" || method === "all" || method === "values" || method === "iterate")
					return (...args: unknown[]) => execute(statement, method, args);
				return (...args: unknown[]) => {
					const result = Reflect.apply(value, statement, args);
					return result === statement ? wrapped : result;
				};
			},
		});
		return wrapped;
	};
	const sharedStatement = (sql: string, statement: FtsStatement): FtsStatement => {
		let current = statement;
		let ended = false;
		const live = (): FtsStatement => {
			if (ended) throw new Error("Statement has finalized");
			if (ftsFinalized(current)) current = compile(sql);
			return current;
		};
		const wrapped: FtsStatement = new Proxy(statement, {
			get(_, method) {
				if (method === "isFinalized") return ended;
				if (method === "finalize")
					return () => {
						ended = true;
					};
				const value = Reflect.get(live(), method);
				if (typeof value !== "function") return value;
				if (method === "run" || method === "get" || method === "all" || method === "values" || method === "iterate")
					return (...args: unknown[]) => {
						const target = live();
						if (!unbound(target, args)) return executeCached(sql, target, method, args);
						const fresh = db.prepare(sql);
						try {
							return execute(fresh, method, args);
						} finally {
							fresh.finalize?.();
						}
					};
				if (method === "as")
					return (...args: unknown[]) => {
						const dedicated = dedicatedStatement(db.prepare(sql));
						const as: unknown = Reflect.get(dedicated, method);
						if (typeof as !== "function") throw new Error("statement_as_unavailable");
						return Reflect.apply(as, dedicated, args);
					};
				return (...args: unknown[]) => {
					const target = live();
					const result = Reflect.apply(value, target, args);
					return result === target ? wrapped : result;
				};
			},
		});
		lend(wrapped);
		return wrapped;
	};
	const proxy = new Proxy(db, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (typeof value !== "function") return value;
			if (key === "core")
				return (op: string, payload: unknown) =>
					coreOperationMutates(op)
						? synchronized(() => Reflect.apply(value, target, [op, payload]))
						: Reflect.apply(value, target, [op, payload]);
			if (key === "exec" || key === "run")
				return (sql: string, ...args: unknown[]) => {
					if (!writes(sql)) return Reflect.apply(value, target, [sql, ...args]);
					loadCurrentSchema(target);
					return synchronized(() => Reflect.apply(value, target, [sql, ...args]));
				};
			if (key === "prepare" || key === "query")
				return (sql: string) => (writes(sql) ? sharedStatement(sql, compile(sql)) : target.prepare(sql));
			if (key === "close")
				return (...args: unknown[]) => {
					finalizeFtsStatements(ftsStatements.get(proxy));
					finalizeFtsStatements(compiled);
					finalizeFtsStatements(ftsStatements.get(target));
					return Reflect.apply(value, target, args);
				};
			return value.bind(target);
		},
	});
	ftsCompilers.set(proxy, (sql) => (writes(sql) ? proxy.prepare(sql) : own(sql)));
	ftsSynchronizedConnections.add(proxy);
	return proxy;
}
