import { coreCall, coreOperationMutates, type MigrationDb } from "@signet/core-binding";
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
import type { FtsBase } from "@signet/core-binding";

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

type FtsStatement = ReturnType<MigrationDb["prepare"]>;
const FTS_STATEMENT_CACHE = 128;
const VECTOR_WRITER_STAMP =
	"SELECT (SELECT data_version FROM pragma_data_version) AS data_version,(SELECT schema_version FROM pragma_schema_version) AS schema_version,EXISTS(SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='_signet_vector_admission_writers') AS marked";
const VECTOR_WRITER_MARKER = "SELECT version FROM temp._signet_vector_admission_writers WHERE projection='*'";
const FTS_TURN_DIRTY = "SELECT 1 FROM temp.fts_admission_turn_dirty LIMIT 1";
export interface FtsWriteStatementOwner {
	readonly compile: (sql: string) => FtsStatement;
	readonly lend: (statement: { readonly isFinalized?: boolean; finalize?(): void }) => void;
}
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
export function prepareFtsAdmissionWriter(db: MigrationDb): void {
	coreCall(db, "shards.fts_prepare_writer", {});
}
export function bindVectorAdmissionWriters(db: MigrationDb): void {
	coreCall(db, "shards.bind_vector_writers", {});
}
export function synchronizeFtsAdmissionWritesInTx(db: MigrationDb): number {
	return coreCall(db, "shards.fts_synchronize", {});
}
export function purgeFtsAgentPartitionsInTx(db: MigrationDb, agentId: string): number {
	return coreCall(db, "shards.fts_purge_agent", { base: "memories_fts", agentId });
}
export function hasPendingFtsAdmissionRepair(db: MigrationDb, base: FtsBase, agentId?: string): boolean {
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_repairs'").get()) return false;
	return coreCall(db, "shards.fts_has_pending", { base, agentId: agentId ?? null });
}
export function repairFtsAdmissionStepInTx(
	db: MigrationDb,
	base: FtsBase,
	limit = 100,
	deadline?: number,
	agentId?: string,
): { phase: string; updated: number } {
	const step = (page: number) =>
		coreCall<{ phase: string; updated: number }>(db, "shards.fts_repair_step", {
			base,
			limit: page,
			agentId: agentId ?? null,
		});
	if (deadline === undefined) return step(limit);
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(deadline))
		throw new RangeError("fts_repair_admission_limit");
	let updated = 0;
	let phase: string | undefined;
	while (updated < limit && performance.now() < deadline) {
		const result = step(1);
		phase = result.phase;
		if (result.updated === 0) break;
		updated += result.updated;
	}
	return { phase: phase ?? (hasPendingFtsAdmissionRepair(db, base, agentId) ? "copying" : "ready"), updated };
}
const ftsSynchronizedConnections = new WeakMap<MigrationDb, () => void>();
export function flushFtsAdmissionWrites(db: MigrationDb): void {
	ftsSynchronizedConnections.get(db)?.();
}
function loadCurrentSchema(db: MigrationDb): void {
	const statement = db.prepare("SELECT 1 FROM main.sqlite_schema LIMIT 0");
	try {
		statement.get();
	} finally {
		statement.finalize?.();
	}
}
export function withFtsAdmissionWrites<T extends MigrationDb & { readonly inTransaction: boolean }>(
	db: T,
	owner?: FtsWriteStatementOwner,
): T {
	if (ftsSynchronizedConnections.has(db)) return db;
	if (
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_repairs'").get() ||
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_pending'").get()
	)
		return db;
	prepareFtsAdmissionWriter(db);
	const own = owner?.compile ?? ((sql: string) => db.prepare(sql));
	const lend = owner?.lend ?? (() => undefined);
	let inside = false;
	let vectorWriterStamp: string | undefined;
	const vectorWriterState = (): string => {
		const stamp = cached(VECTOR_WRITER_STAMP).get();
		const marker = stamp?.marked === 1 ? cached(VECTOR_WRITER_MARKER).get()?.version : null;
		return `${String(stamp?.data_version)}/${String(stamp?.schema_version)}/${String(marker)}`;
	};
	const bindVectorWriters = (): void => {
		if (vectorWriterState() === vectorWriterStamp) return;
		bindVectorAdmissionWriters(db);
		vectorWriterStamp = vectorWriterState();
	};
	const synchronized = <R>(run: () => R): R => {
		if (inside) return run();
		const nested = db.inTransaction;
		db.exec(nested ? "SAVEPOINT fts_admission_write" : "BEGIN IMMEDIATE");
		inside = true;
		try {
			bindVectorWriters();
			const result = run();
			if (cached(FTS_TURN_DIRTY).get()) synchronizeFtsAdmissionWritesInTx(db);
			db.exec(nested ? "RELEASE fts_admission_write" : "COMMIT");
			return result;
		} catch (error) {
			attempt(() => db.exec(nested ? "ROLLBACK TO fts_admission_write;RELEASE fts_admission_write" : "ROLLBACK"));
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
	const cached = (sql: string): FtsStatement => {
		const hit = compiled.get(sql);
		compiled.delete(sql);
		if (hit && !ftsFinalized(hit)) {
			compiled.set(sql, hit);
			return hit;
		}
		const statement = own(sql);
		cacheFtsStatement(compiled, sql, statement);
		return statement;
	};
	const compile = (sql: string): FtsStatement => {
		loadCurrentSchema(db);
		return cached(sql);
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
					finalizeFtsStatements(compiled);
					return Reflect.apply(value, target, args);
				};
			return value.bind(target);
		},
	});
	ftsSynchronizedConnections.set(proxy, () => {
		if (inside || (vectorWriterState() === vectorWriterStamp && !cached(FTS_TURN_DIRTY).get())) return;
		synchronized(() => undefined);
	});
	return proxy;
}
