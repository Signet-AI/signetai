import { attempt } from "./attempt";
import type { MigrationDb } from "./migrations/contract";
import {
	inFlightClassificationJobsSql,
	readAdmissionKeySql,
	usesAdmissionShards,
	readScopeSql,
	type ReadScope,
} from "./read-scope";
import { ClassifiedDestinationError, currentWritePrincipal } from "./write-principal";

export const FTS_BASES = [
	"memories_fts",
	"memory_hints_fts",
	"session_transcripts_fts",
	"memory_artifacts_fts",
	"entities_fts",
] as const;
export type FtsBase = (typeof FTS_BASES)[number];
const SOURCES: Record<FtsBase, { table: string; columns: readonly string[] }> = {
	memories_fts: { table: "memories", columns: ["content"] },
	memory_hints_fts: { table: "memory_hints", columns: ["hint"] },
	session_transcripts_fts: { table: "session_transcripts", columns: ["content"] },
	memory_artifacts_fts: { table: "memory_artifacts", columns: ["content", "source_path"] },
	entities_fts: { table: "entities", columns: ["name", "canonical_name"] },
};
function compartment(c: number): number {
	if (!Number.isSafeInteger(c) || c < 1) throw new Error("Invalid compartment");
	return c;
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
export function installCompartmentFts(db: MigrationDb, base: FtsBase, c: number | null): void {
	const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name=? AND type='table'").get(base);
	if (typeof schema?.sql !== "string") return;
	const { table, columns } = SOURCES[base];
	const name = c === null ? base : `${base}__c${compartment(c)}`;
	if (c !== null)
		db.exec(
			schema.sql.replace(
				/CREATE VIRTUAL TABLE\s+(?:IF NOT EXISTS\s+)?["`[]?\w+["`\]]?/i,
				`CREATE VIRTUAL TABLE IF NOT EXISTS ${name}`,
			),
		);
	const condition = (row: string) => `${row}.compartment_id IS ${c === null ? "NULL" : compartment(c)}`;
	const names = columns.join(", ");
	const values = (row: string) => columns.map((col) => `${row}.${col}`).join(", ");
	for (const suffix of ["ai", "ad", "au"]) db.exec(`DROP TRIGGER IF EXISTS ${name}_${suffix}`);
	db.exec(`
 CREATE TRIGGER ${name}_ai AFTER INSERT ON ${table} WHEN ${condition("new")} BEGIN
 INSERT INTO ${name}(rowid, ${names}) VALUES(new.rowid, ${values("new")}); END;
 CREATE TRIGGER ${name}_ad AFTER DELETE ON ${table} WHEN ${condition("old")} BEGIN
 INSERT INTO ${name}(${name}, rowid, ${names}) VALUES('delete', old.rowid, ${values("old")}); END;
 CREATE TRIGGER ${name}_au AFTER UPDATE OF ${names},compartment_id ON ${table} BEGIN
 INSERT INTO ${name}(${name}, rowid, ${names}) SELECT 'delete', old.rowid, ${values("old")} WHERE ${condition("old")};
 INSERT INTO ${name}(rowid, ${names}) SELECT new.rowid, ${values("new")} WHERE ${condition("new")}; END;
 `);
}
export function rebuildBaseCompartmentFts(db: MigrationDb): void {
	for (const base of FTS_BASES) {
		const { table, columns } = SOURCES[base];
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(base)) continue;
		for (const row of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?").all(table)) {
			if (
				typeof row.name === "string" &&
				typeof row.sql === "string" &&
				new RegExp(`INSERT INTO ${base}\\s*\\(`).test(row.sql)
			) {
				if (!/^\w+$/.test(row.name)) throw new Error("Invalid trigger name");
				db.exec(`DROP TRIGGER ${row.name}`);
			}
		}
		installCompartmentFts(db, base, null);
		db.exec(
			`INSERT INTO ${base}(${base}) VALUES('delete-all'); INSERT INTO ${base}(rowid,${columns.join(",")}) SELECT rowid,${columns.join(",")} FROM ${table} WHERE compartment_id IS NULL`,
		);
	}
	if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='memories_fts_state'").get()) {
		db.exec(
			`UPDATE memories_fts_state SET memory_count=(SELECT COUNT(*) FROM memories WHERE compartment_id IS NULL), indexed_count=(SELECT COUNT(*) FROM memories_fts_docsize)`,
		);
	}
}
export function ensureCompartmentShards(db: MigrationDb, c: number, dims: number): void {
	compartment(c);
	for (const base of FTS_BASES) installCompartmentFts(db, base, c);
	if (dims === 0) {
		for (const base of ["vec_embeddings", "vec_embeddings_staging"]) {
			const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name=? AND type='table'").get(base);
			if (typeof schema?.sql === "string" && /USING\s+vec0/i.test(schema.sql) && /id\s+TEXT/i.test(schema.sql))
				db.exec(
					schema.sql.replace(
						/CREATE VIRTUAL TABLE\s+(?:IF NOT EXISTS\s+)?["`[]?\w+["`\]]?/i,
						`CREATE VIRTUAL TABLE IF NOT EXISTS ${base}__c${c}`,
					),
				);
		}
		return;
	}
	if (!Number.isSafeInteger(dims) || dims < 1 || dims > 65536) throw new Error("Invalid vector dimensions");
	db.exec(
		`CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings__c${c} USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[${dims}] distance_metric=cosine)`,
	);
}
export function compartmentFor(db: MigrationDb, classificationIds: readonly string[]): number | null {
	const ids = [...new Set(classificationIds)].sort();
	if (ids.length === 0) return null;
	if (ids.some((id) => !/^cls_[a-zA-Z0-9_-]+$/.test(id))) throw new Error("Invalid classification id");
	const key = ids.join(",");
	const existing = db.prepare("SELECT id FROM compartments WHERE key=?").get(key);
	if (typeof existing?.id === "number") return existing.id;
	db.prepare("INSERT OR IGNORE INTO compartments(key,created_at) VALUES (?,?)").run(key, new Date().toISOString());
	const row = db.prepare("SELECT id FROM compartments WHERE key=?").get(key);
	if (typeof row?.id !== "number") throw new Error("Compartment not created");
	for (const id of ids)
		db.prepare("INSERT OR IGNORE INTO compartment_members(compartment_id,classification_id) VALUES (?,?)").run(
			row.id,
			id,
		);
	ensureCompartmentShards(db, row.id, 0);
	return row.id;
}

export interface CompartmentWriteScope {
	readonly agentId: string;
	readonly sessionKey?: string | null;
	readonly sourceId?: string | null;
	readonly memoryId?: string | null;
	readonly parentCompartment?: number | null;
}
export function classificationsForWrite(
	db: Pick<MigrationDb, "prepare">,
	input: CompartmentWriteScope,
): readonly string[] {
	if (!input.agentId) throw new Error("agent_required");
	const labels = new Set<string>();
	const schema = shardSchema(db);
	const add = (rows: readonly Record<string, unknown>[]) => {
		for (const row of rows) if (typeof row.classification_id === "string") labels.add(row.classification_id);
	};
	if (input.parentCompartment !== undefined && input.parentCompartment !== null)
		add(
			ftsStatement(db, "SELECT classification_id FROM compartment_members WHERE compartment_id=?").all(
				input.parentCompartment,
			),
		);
	const assignments = (session: unknown, source: unknown, memory: unknown) => {
		const sessions =
			typeof session === "string"
				? [...new Set([session, `session:${session}`, ...(session.startsWith("session:") ? [session.slice(8)] : [])])]
				: [];
		const sources: string[] = [];
		if (typeof source === "string") {
			sources.push(source);
			for (let i = source.indexOf(":"); i >= 0; i = source.indexOf(":", i + 1)) sources.push(source.slice(0, i));
		}
		add(
			ftsStatement(
				db,
				"SELECT classification_id FROM classification_assignments WHERE target_kind='agent' AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='session' AND target_id IN (SELECT value FROM json_each(?)) AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='source' AND target_id IN (SELECT value FROM json_each(?)) AND agent_id=? UNION ALL SELECT classification_id FROM classification_assignments WHERE target_kind='memory' AND target_id=? AND agent_id=?",
			).all(
				input.agentId,
				JSON.stringify(sessions),
				input.agentId,
				JSON.stringify(sources),
				input.agentId,
				memory,
				input.agentId,
			),
		);
		if (schema.tables.has("org_jobs")) {
			const targets = [
				["agent", [input.agentId]],
				["session", sessions],
				["source", sources],
				["memory", typeof memory === "string" ? [memory] : []],
			] as const;
			const arms: string[] = [];
			const args: string[] = [];
			for (const [kind, ids] of targets) {
				if (ids.length === 0) continue;
				arms.push(
					"SELECT json_extract(params_json,'$.id') AS classification_id FROM org_jobs WHERE json_valid(params_json) AND kind='classify' AND status IN ('pending','running') AND json_extract(params_json,'$.target.agentId')=? AND json_extract(params_json,'$.target.kind')=? " +
						(kind === "agent"
							? ""
							: " AND json_extract(params_json,'$.target.id') IN (SELECT value FROM json_each(?))"),
				);
				args.push(input.agentId, kind);
				if (kind !== "agent") args.push(JSON.stringify(ids));
			}
			add(ftsStatement(db, arms.join(" UNION ALL ")).all(...args));
		}
	};
	assignments(input.sessionKey ?? null, input.sourceId ?? null, input.memoryId ?? null);
	if (input.memoryId && schema.tables.has("memories")) {
		const columns = tableColumns(db, "memories");
		const parent = ftsStatement(
			db,
			`SELECT compartment_id,${columns.has("source_id") ? "source_id" : "NULL AS source_id"} FROM memories WHERE id=? AND agent_id=?`,
		).get(input.memoryId, input.agentId);
		if (typeof parent?.compartment_id === "number")
			add(
				ftsStatement(db, "SELECT classification_id FROM compartment_members WHERE compartment_id=?").all(
					parent.compartment_id,
				),
			);
		if (parent) assignments(parent.source_id, parent.source_id, input.memoryId);
	}
	if (input.sourceId)
		for (const [table, key] of [
			["memory_artifacts", "source_path"],
			["session_transcripts", "session_key"],
		]) {
			if (!table || !key || !schema.tables.has(table)) continue;
			for (const parent of ftsStatement(
				db,
				`SELECT compartment_id,source_id,session_key FROM ${table} WHERE agent_id=? AND ${key}=?`,
			).all(input.agentId, input.sourceId)) {
				if (typeof parent.compartment_id === "number")
					add(
						ftsStatement(db, "SELECT classification_id FROM compartment_members WHERE compartment_id=?").all(
							parent.compartment_id,
						),
					);
				assignments(parent.session_key, parent.source_id, null);
			}
		}
	const principal = currentWritePrincipal();
	if (
		principal &&
		labels.size > 0 &&
		ftsStatement(
			db,
			"SELECT 1 FROM json_each(?) label WHERE NOT EXISTS(SELECT 1 FROM classification_audience a WHERE a.classification_id=label.value AND ((a.principal_kind='user' AND a.principal_id=?) OR (a.principal_kind='group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id=?)))) LIMIT 1",
		).get(JSON.stringify([...labels]), principal.userId, principal.userId)
	)
		throw new ClassifiedDestinationError();
	return [...labels].sort();
}
export function assertLocalBundleRestore(db: Pick<MigrationDb, "prepare">): void {
	if (
		db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='organization'").get() &&
		db.prepare("SELECT 1 FROM organization WHERE id=1 AND claimed_at IS NOT NULL").get()
	)
		throw new Error("org_policy");
}

export function compartmentForWrite(db: MigrationDb, input: CompartmentWriteScope): number | null {
	return compartmentFor(db, classificationsForWrite(db, input));
}

interface ShardSchema {
	version: unknown;
	tables: Map<string, string>;
	columns: Map<string, ReadonlySet<string>>;
}
const shardSchemas = new WeakMap<Pick<MigrationDb, "prepare">, ShardSchema>();
function shardSchema(db: Pick<MigrationDb, "prepare">): ShardSchema {
	const version = db.prepare("PRAGMA schema_version").get()?.schema_version;
	const hit = shardSchemas.get(db);
	if (hit?.version === version) return hit;
	const tables = new Map<string, string>();
	for (const row of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table'").all())
		if (typeof row.name === "string" && typeof row.sql === "string") tables.set(row.name, row.sql);
	const schema = { version, tables, columns: new Map<string, ReadonlySet<string>>() };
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
function tableColumns(db: Pick<MigrationDb, "prepare">, table: string): ReadonlySet<string> {
	const schema = shardSchema(db);
	const hit = schema.columns.get(table);
	if (hit) return hit;
	if (!/^\w+$/.test(table)) throw new Error("invalid_table");
	const columns = new Set(
		db
			.prepare(`PRAGMA table_info(${table})`)
			.all()
			.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
	);
	schema.columns.set(table, columns);
	return columns;
}
export function syncEmbeddingCompartment(
	db: MigrationDb,
	store: "embeddings" | "embeddings_staging",
	id: string,
	projection?: "vec_embeddings" | "vec_embeddings_staging",
	vector?: Float32Array,
	staleDimensions: "reject" | "skip" = "reject",
): number {
	inheritEmbeddingCompartment(db, store, id);
	const columns = tableColumns(db, store);
	const row = cachedStatement(
		db,
		`SELECT id,vector,dimensions,${columns.has("compartment_id") ? "compartment_id" : "NULL AS compartment_id"}${columns.has("projection_compartment_id") ? ",projection_compartment_id" : ""} FROM ${store} WHERE id=?`,
	).get(id);
	let base = projection ?? (store === "embeddings" ? "vec_embeddings" : "vec_embeddings_staging");
	let schema = shardSchema(db);
	if (projection === undefined && schema.tables.has("embedding_index_state")) {
		const profile = store === "embeddings" ? "active_profile_json" : "staging_profile_json";
		const fallback =
			store === "embeddings_staging"
				? "CASE WHEN json_valid(active_profile_json) AND json_extract(active_profile_json,'$.projectionSlot')='staging' THEN 'active' ELSE 'staging' END"
				: "'active'";
		const state = cachedStatement(
			db,
			`SELECT COALESCE(CASE WHEN json_valid(${profile}) THEN json_extract(${profile},'$.projectionSlot') END,${fallback}) slot,CASE WHEN json_valid(${profile}) THEN json_extract(${profile},'$.dimensions') END dimensions FROM embedding_index_state WHERE id=1`,
		).get();
		if (
			store === "embeddings_staging" &&
			typeof state?.dimensions === "number" &&
			row &&
			row.dimensions !== state.dimensions
		)
			return 0;
		if (state?.slot === "staging") base = "vec_embeddings_staging";
		else if (state?.slot === "active") base = "vec_embeddings";
	}
	if (!row || !schema.tables.has(base)) return 0;
	const c = typeof row.compartment_id === "number" ? compartment(row.compartment_id) : null;
	const previous = columns.has("projection_compartment_id") ? row.projection_compartment_id : row.compartment_id;
	const old = typeof previous === "number" ? `${base}__c${compartment(previous)}` : base;
	if (schema.tables.has(old)) cachedStatement(db, `DELETE FROM ${old} WHERE id=?`).run(id);
	if (row.vector === null && vector === undefined) return 0;
	const payload = vector ?? row.vector;
	const projectedDimensions = /embedding\s+FLOAT\[(\d+)\]/i.exec(schema.tables.get(base) ?? "")?.[1];
	if (
		staleDimensions === "skip" &&
		projectedDimensions &&
		ArrayBuffer.isView(payload) &&
		payload.byteLength !== Number(projectedDimensions) * 4
	)
		return 0;
	const target = c === null ? base : `${base}__c${c}`;
	if (!schema.tables.has(target)) {
		const definition = schema.tables.get(base);
		if (!definition) throw new Error("vector_index_missing");
		db.exec(
			/USING\s+vec0/i.test(definition)
				? definition.replace(
						/CREATE VIRTUAL TABLE\s+(?:IF NOT EXISTS\s+)?["`[]?\w+["`\]]?/i,
						`CREATE VIRTUAL TABLE ${target}`,
					)
				: `CREATE TABLE ${target}(id TEXT PRIMARY KEY,embedding BLOB)`,
		);
		schema = shardSchema(db);
		if (!schema.tables.has(target)) throw new Error("vector_shard_missing");
	}
	cachedStatement(db, `INSERT INTO ${target}(id,embedding) VALUES (?,?)`).run(id, vector ?? row.vector);
	const changes = cachedStatement(db, "SELECT changes() n").get();
	if (typeof changes?.n !== "number") throw new Error("vector_projection_count_missing");
	if (columns.has("projection_compartment_id"))
		cachedStatement(db, `UPDATE ${store} SET projection_compartment_id=? WHERE id=?`).run(c, id);
	syncVectorAdmission(db, base, store, id, vector);
	return changes.n;
}
export function inheritEmbeddingCompartment(
	db: MigrationDb,
	store: "embeddings" | "embeddings_staging",
	id: string,
): void {
	const columns = tableColumns(db, store);
	if (!columns.has("source_id") || !columns.has("compartment_id")) return;
	const row = cachedStatement(db, `SELECT agent_id,source_type,source_id,compartment_id FROM ${store} WHERE id=?`).get(
		id,
	);
	if (!row) return;
	let agent = typeof row.agent_id === "string" ? row.agent_id : null;
	let parent: number | null = null;
	const sources =
		row.source_type === "memory"
			? [["memories", "id"]]
			: row.source_type === "skill"
				? [["entities", "id"]]
				: [
						["memory_artifacts", "source_path"],
						["session_transcripts", "session_key"],
					];
	for (const [table, key] of sources) {
		if (!table || !key || !shardSchema(db).tables.has(table)) continue;
		const source = cachedStatement(
			db,
			`SELECT agent_id,compartment_id FROM ${table} WHERE ${key}=?${agent === null ? "" : " AND agent_id=?"}`,
		).get(...(agent === null ? [row.source_id] : [row.source_id, agent]));
		if (typeof source?.agent_id === "string") agent = source.agent_id;
		if (typeof source?.compartment_id === "number")
			parent = compartmentFor(db, [
				...cachedStatement(db, "SELECT classification_id FROM compartment_members WHERE compartment_id IN (?,?)")
					.all(parent, source.compartment_id)
					.flatMap((r) => (typeof r.classification_id === "string" ? [r.classification_id] : [])),
			]);
	}
	if (agent === null) return;
	const c = compartmentForWrite(db, {
		agentId: agent,
		sourceId: typeof row.source_id === "string" ? row.source_id : null,
		memoryId: row.source_type === "memory" && typeof row.source_id === "string" ? row.source_id : null,
		parentCompartment: parent,
	});
	if (c !== row.compartment_id || agent !== row.agent_id)
		cachedStatement(db, `UPDATE ${store} SET compartment_id=?,agent_id=? WHERE id=?`).run(c, agent, id);
}

export function resetVectorAdmissionProjection(db: MigrationDb, base: VectorProjectionBase): void {
	if (!shardSchema(db).tables.has("vector_shard_repairs")) return;
	const state = db.prepare("SELECT job_id FROM vector_shard_repairs WHERE projection=?").get(base);
	if (state?.job_id != null) throw new Error("vector_projection_repair_busy");
	db.prepare(
		"UPDATE vector_shard_repairs SET phase='pending',building_generation=NULL,cursor='',job_id=NULL WHERE projection=?",
	).run(base);
}
export function resetCompartmentVectorShards(db: MigrationDb, base: string): void {
	if (base !== "vec_embeddings" && base !== "vec_embeddings_staging") throw new Error("Invalid vector base");
	resetVectorAdmissionProjection(db, base);
	for (const row of db
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?")
		.all(`${base}__c[0-9]*`))
		if (typeof row.name === "string" && /^vec_embeddings(?:_staging)?__c[1-9][0-9]*$/.test(row.name))
			db.exec(`DROP TABLE ${row.name}`);
}
export function deleteCompartmentVectors(db: MigrationDb, ids: readonly string[]): void {
	for (const row of db
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'vec_embeddings*'")
		.all()) {
		if (
			typeof row.name !== "string" ||
			!/^vec_embeddings(?:_staging)?(?:(?:__c[1-9][0-9]*)|(?:__admission_[01]))?$/.test(row.name)
		)
			continue;
		if (/__admission_[01]$/.test(row.name)) {
			const projection = row.name.replace(/__admission_[01]$/, "");
			const members = db.prepare(
				"SELECT json_array(embedding_id,generation) id FROM vector_shard_members WHERE projection=? AND embedding_id=?",
			);
			const remove = db.prepare(`DELETE FROM ${row.name} WHERE id=?`);
			for (const id of ids) for (const member of members.all(projection, id)) remove.run(member.id);
		} else {
			const remove = db.prepare(`DELETE FROM ${row.name} WHERE id=?`);
			for (const id of ids) remove.run(id);
		}
	}
	if (shardSchema(db).tables.has("vector_shard_members"))
		for (const id of ids)
			db.prepare(
				"DELETE FROM vector_shard_members WHERE projection IN ('vec_embeddings','vec_embeddings_staging') AND embedding_id=?",
			).run(id);
}

export function missingCompartmentVectorSql(db: MigrationDb, base: string, alias: string): string {
	const compartmentColumn = Boolean(
		db.prepare("SELECT 1 FROM pragma_table_info('embeddings') WHERE name='compartment_id'").get(),
	);
	const shards = compartmentColumn
		? db
				.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?")
				.all(`${base.replace(/_rowids$/, "")}__c[0-9]*`)
				.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))
		: [];
	return missingCompartmentVectorPredicate(base, alias, { compartmentColumn, shards });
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

export function rebuildCompartmentFtsShards(db: MigrationDb): void {
	for (const base of FTS_BASES) {
		const { table, columns } = SOURCES[base];
		if (
			!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(base) ||
			!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name='compartment_id'`).get()
		)
			continue;
		const ids = new Set(
			db
				.prepare(`SELECT DISTINCT compartment_id id FROM ${table} WHERE compartment_id IS NOT NULL`)
				.all()
				.flatMap((r) => (typeof r.id === "number" ? [r.id] : [])),
		);
		for (const row of db
			.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?")
			.all(`${base}__c[0-9]*`))
			if (typeof row.name === "string" && new RegExp(`^${base}__c[1-9][0-9]*$`).test(row.name))
				ids.add(Number(row.name.split("__c")[1]));
		for (const c of ids) {
			installCompartmentFts(db, base, c);
			const shard = `${base}__c${c}`;
			db.exec(
				`INSERT INTO ${shard}(${shard}) VALUES('delete-all');INSERT INTO ${shard}(rowid,${columns.join(",")}) SELECT rowid,${columns.join(",")} FROM ${table} WHERE compartment_id=${compartment(c)}`,
			);
		}
	}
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

export type VectorProjectionBase = "vec_embeddings" | "vec_embeddings_staging";
function vectorAdmissionRowsSql(
	store: "embeddings" | "embeddings_staging",
	wanted: string,
	preparingBase?: VectorProjectionBase,
): string {
	const preparingJob = preparingBase ? "_vector_build.job_id" : undefined;
	const memoryLabels = inFlightClassificationJobsSql("m", undefined, preparingJob);
	const embeddingLabels = inFlightClassificationJobsSql(
		"e",
		{
			memory: "source_id",
			source: "source_id",
			session: null,
		},
		preparingJob,
	);
	const preparation = preparingBase
		? ` JOIN vector_shard_repairs _vector_build ON _vector_build.projection='${preparingBase}'`
		: "";
	return `SELECT e.id,e.agent_id,CASE WHEN e.source_type='memory' THEN 1 ELSE 0 END recall_kind,CASE WHEN m.id IS NULL OR m.visibility='global' THEN 'global' WHEN m.visibility='archived' THEN 'archived' ELSE 'private' END visibility,m.project,CASE WHEN m.id IS NOT NULL THEN m.compartment_id ELSE e.compartment_id END compartment_id,e.compartment_id embedding_compartment_id,(SELECT json_group_array(value) FROM (SELECT value FROM json_each(${memoryLabels}) UNION SELECT value FROM json_each(${embeddingLabels}) ORDER BY value)) in_flight_jobs FROM ${store} e${preparation} LEFT JOIN memories m ON m.id=e.source_id AND e.source_type='memory' WHERE e.id=${wanted} AND e.agent_id IS NOT NULL AND length(e.agent_id)>0 AND (e.source_type!='memory' OR (m.id IS NOT NULL AND m.agent_id=e.agent_id))`;
}
function vectorAdmissionFingerprint(alias: string): string {
	return `json_array(${alias}.agent_id,${alias}.visibility,${alias}.project,${alias}.compartment_id,${alias}.embedding_compartment_id,json(${alias}.in_flight_jobs),${alias}.recall_kind)`;
}
function vectorRecallRowsSql(
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	condition: string,
): string {
	const members = `SELECT s.partition_id,e.id FROM ${store} e CROSS JOIN vector_shard_members s ON s.projection='${base}' AND s.embedding_id=e.id WHERE ${condition}`;
	return `DELETE FROM vector_shard_recall_rows WHERE (partition_id,embedding_id) IN (${members});
	INSERT INTO vector_shard_recall_rows(partition_id,embedding_id,memory_id,memory_scope,is_current,is_aggregate) SELECT s.partition_id,e.id,m.id,m.scope,CASE WHEN m.id IS NOT NULL AND m.is_deleted=0 AND m.superseded_by IS NULL AND m.stale_at IS NULL THEN 1 ELSE 0 END,CASE WHEN m.source_type='aggregate-recall' THEN 1 ELSE 0 END FROM ${store} e CROSS JOIN vector_shard_members s ON s.projection='${base}' AND s.embedding_id=e.id LEFT JOIN memories m ON e.source_type='memory' AND m.id=e.source_id AND m.agent_id=e.agent_id WHERE ${condition};`;
}
function vectorAdmissionRemoveSql(base: VectorProjectionBase, ids: string): string {
	const queue = `_vector_admission_remove_${base}`;
	return `DELETE FROM ${queue};INSERT INTO ${queue}(id) ${ids};DELETE FROM ${queue};`;
}
function vectorAdmissionMoveSql(
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	table: string,
	wanted: string,
	generation: number,
	preparing = false,
	fallbackTable: string = base,
	vectorBytes?: number,
): string {
	const rows = vectorAdmissionRowsSql(store, wanted, preparing ? base : undefined);
	const fingerprint = vectorAdmissionFingerprint("r");
	const live = `SELECT m.generation FROM vector_shard_members m JOIN vector_shard_keys k ON k.id=m.partition_id WHERE m.projection='${base}' AND m.embedding_id=${wanted} AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM vector_shard_repairs WHERE projection='${base}')`;
	const fallbackId = fallbackTable === base ? "e.id" : `(SELECT json_array(e.id,generation) FROM (${live}) LIMIT 1)`;
	const removal = preparing
		? `DELETE FROM ${table} WHERE id=json_array(${wanted},${generation}); DELETE FROM vector_shard_members WHERE projection='${base}' AND generation=${generation} AND embedding_id=${wanted};`
		: `${vectorAdmissionRemoveSql(base, `SELECT json_array(${wanted},generation) FROM (${live})`)} DELETE FROM vector_shard_members WHERE projection='${base}' AND embedding_id=${wanted} AND EXISTS(SELECT 1 FROM vector_shard_keys k WHERE k.id=vector_shard_members.partition_id AND k.projection='${base}' AND k.retired_generation IS NULL AND k.generation<=${generation});`;
	return `
	DELETE FROM _vector_admission_transfer;
	INSERT INTO _vector_admission_transfer(id,vector) SELECT e.id,COALESCE((SELECT vector FROM _vector_admission_override WHERE id=e.id),e.vector,(SELECT embedding FROM ${fallbackTable} WHERE id=${fallbackId}),(SELECT embedding FROM ${base} WHERE id=e.id)) FROM ${store} e WHERE e.id=${wanted};
	${removal}
	INSERT OR IGNORE INTO vector_shard_keys(projection,generation,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,recall_kind) SELECT '${base}',${generation},${fingerprint},r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs,r.recall_kind FROM (${rows}) r;
	INSERT INTO ${table}(id,admission,embedding) SELECT json_array(r.id,${generation}),k.id,t.vector FROM (${rows}) r JOIN vector_shard_keys k ON k.projection='${base}' AND k.generation=${generation} AND k.fingerprint=${fingerprint} JOIN _vector_admission_transfer t ON t.id=r.id WHERE t.vector IS NOT NULL${vectorBytes === undefined ? "" : ` AND length(t.vector)=${vectorBytes}`};
	INSERT INTO vector_shard_members(projection,generation,embedding_id,partition_id) SELECT '${base}',${generation},json_extract(v.id,'$[0]'),v.admission FROM ${table} v WHERE v.id=json_array(${wanted},${generation});
	INSERT OR REPLACE INTO vector_shard_singletons(partition_id,vector) SELECT k.id,t.vector FROM vector_shard_members m CROSS JOIN vector_shard_keys k ON k.id=m.partition_id CROSS JOIN _vector_admission_transfer t ON t.id=m.embedding_id WHERE m.projection='${base}' AND m.generation=${generation} AND m.embedding_id=${wanted} AND k.row_count=1;
	${vectorRecallRowsSql(base, store, `e.id=${wanted}`)}
	DELETE FROM _vector_admission_transfer;`;
}
const vectorAdmissionWriters = new WeakMap<MigrationDb, Map<string, unknown>>();
export function prepareVectorAdmissionWriter(
	db: MigrationDb,
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	initialize = true,
): boolean {
	if (!shardSchema(db).tables.has("vector_shard_repairs")) return false;
	let state = db
		.prepare(
			"SELECT phase,store,source_root,job_id,active_slot,active_generation,building_generation FROM vector_shard_repairs WHERE projection=?",
		)
		.get(base);
	if (typeof state?.active_generation !== "number") return false;
	const sourceRoot = db
		.prepare("SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'")
		.get(store)?.rootpage;
	if (typeof sourceRoot !== "number") return false;
	if (state.store !== store || state.source_root !== sourceRoot) {
		if (!initialize) return false;
		resetVectorAdmissionProjection(db, base);
		db.prepare("UPDATE vector_shard_repairs SET store=?,source_root=? WHERE projection=?").run(store, sourceRoot, base);
		state = db
			.prepare(
				"SELECT phase,store,source_root,job_id,active_slot,active_generation,building_generation FROM vector_shard_repairs WHERE projection=?",
			)
			.get(base);
		if (typeof state?.active_generation !== "number") throw new Error("vector_repair_marker_missing");
	}
	const definition = shardSchema(db).tables.get(base);
	const dimensions = definition ? /embedding\s+FLOAT\[(\d+)\]/i.exec(definition)?.[1] : undefined;
	if (!dimensions) return false;
	const slot = state.active_slot === 1 ? 1 : 0;
	const table = `${base}__admission_${slot}`;
	if (
		initialize &&
		state.phase === "ready" &&
		!shardSchema(db).tables.has(table) &&
		db.prepare(`SELECT 1 FROM ${store} LIMIT 1`).get()
	) {
		resetVectorAdmissionProjection(db, base);
		return prepareVectorAdmissionWriter(db, base, store, initialize);
	}
	if (initialize && state.phase === "ready" && !shardSchema(db).tables.has(table))
		db.exec(
			`CREATE VIRTUAL TABLE ${table} USING vec0(id TEXT PRIMARY KEY,admission INTEGER partition key,embedding FLOAT[${dimensions}] distance_metric=cosine,chunk_size=64)`,
		);
	let nativeDimensions = shardSchema(db)
		.tables.get(table)
		?.match(/embedding\s+FLOAT\[(\d+)\]/i)?.[1];
	if (initialize && state.phase === "copying" && state.job_id === null && nativeDimensions !== dimensions) {
		db.exec(`DROP TABLE IF EXISTS ${table}`);
		db.exec(
			`CREATE VIRTUAL TABLE ${table} USING vec0(id TEXT PRIMARY KEY,admission INTEGER partition key,embedding FLOAT[${dimensions}] distance_metric=cosine,chunk_size=64)`,
		);
		nativeDimensions = dimensions;
	}
	const available =
		nativeDimensions === dimensions &&
		state.active_generation > 0 &&
		(state.phase !== "pending" || state.job_id !== null);
	const version = () =>
		JSON.stringify([
			db.prepare("PRAGMA schema_version").get()?.schema_version,
			db.prepare("PRAGMA temp.schema_version").get()?.schema_version,
			state.phase,
			state.active_slot,
			state.active_generation,
			state.building_generation,
		]);
	let cache = vectorAdmissionWriters.get(db);
	if (!cache) {
		cache = new Map();
		vectorAdmissionWriters.set(db, cache);
	}
	if (cache.get(base) === version()) return available;
	db.exec(
		"CREATE TEMP TABLE IF NOT EXISTS _vector_admission_transfer(id TEXT PRIMARY KEY,vector BLOB);CREATE TEMP TABLE IF NOT EXISTS _vector_admission_override(id TEXT PRIMARY KEY,vector BLOB)",
	);
	for (const event of ["ai", "au", "ad", "parent_au", "parent_ad", "job_ai", "recall_au", "remove_ai"] as const)
		db.exec(`DROP TRIGGER IF EXISTS temp.${base}_admission_${event}`);
	if (available)
		db.exec(`CREATE TEMP TABLE IF NOT EXISTS _vector_admission_remove_${base}(id TEXT PRIMARY KEY);
		CREATE TEMP TRIGGER ${base}_admission_remove_ai AFTER INSERT ON _vector_admission_remove_${base} BEGIN DELETE FROM ${table} WHERE id=new.id; END`);
	const journal = (wanted: string) => {
		const rows = vectorAdmissionRowsSql(store, wanted, base);
		return `INSERT OR IGNORE INTO vector_shard_repair_partitions SELECT b.projection,b.building_generation,m.partition_id FROM vector_shard_repairs b JOIN org_jobs j ON j.id=b.job_id JOIN ${store} candidate ON candidate.id=${wanted} AND candidate.agent_id=json_extract(j.params_json,'$.target.agentId') JOIN vector_shard_members m ON m.projection=b.projection AND m.embedding_id=candidate.id JOIN vector_shard_keys k ON k.id=m.partition_id AND k.retired_generation IS NULL AND k.generation<=b.active_generation WHERE b.projection='${base}' AND b.building_generation IS NOT NULL AND EXISTS(SELECT 1 FROM (${rows}) r,json_each(r.in_flight_jobs) labels WHERE labels.value=b.job_id);
		UPDATE vector_shard_repairs SET phase=CASE WHEN phase='pending' THEN phase ELSE 'copying' END,cursor=CASE WHEN phase='pending' THEN cursor ELSE '' END WHERE projection='${base}' AND job_id IS NOT NULL AND changes()>0;
		INSERT OR IGNORE INTO vector_shard_dirty(projection,generation,embedding_id) SELECT b.projection,b.building_generation,${wanted} FROM vector_shard_repairs b WHERE b.projection='${base}' AND b.building_generation IS NOT NULL AND (b.job_id IS NULL OR EXISTS(SELECT 1 FROM vector_shard_members m JOIN vector_shard_repair_partitions p ON p.partition_id=m.partition_id AND p.projection=b.projection AND p.generation=b.building_generation WHERE m.projection=b.projection AND m.embedding_id=${wanted}));`;
	};
	const move = available
		? vectorAdmissionMoveSql(
				base,
				store,
				table,
				"new.id",
				state.active_generation,
				false,
				table,
				Number(dimensions) * 4,
			)
		: "";
	const remove = available
		? `${vectorAdmissionRemoveSql(base, `SELECT json_array(embedding_id,generation) FROM vector_shard_members WHERE projection='${base}' AND embedding_id=old.id`)} DELETE FROM vector_shard_members WHERE projection='${base}' AND embedding_id=old.id;`
		: "";
	db.exec(`CREATE TEMP TRIGGER ${base}_admission_ai AFTER INSERT ON ${store} BEGIN ${move} ${journal("new.id")} END`);
	db.exec(
		`CREATE TEMP TRIGGER ${base}_admission_au AFTER UPDATE OF id,vector,agent_id,compartment_id,source_id,source_type,dimensions ON ${store} BEGIN ${journal("old.id")} ${move} ${journal("new.id")} END`,
	);
	db.exec(`CREATE TEMP TRIGGER ${base}_admission_ad AFTER DELETE ON ${store} BEGIN ${journal("old.id")} ${remove} END`);
	db.exec(
		`CREATE TEMP TRIGGER ${base}_admission_recall_au AFTER UPDATE OF is_deleted,superseded_by,stale_at,scope,source_type ON memories BEGIN ${vectorRecallRowsSql(base, store, "e.source_type='memory' AND e.source_id=new.id")} END`,
	);
	for (const event of ["UPDATE OF id,agent_id,visibility,project,compartment_id,source_id", "DELETE"] as const) {
		const suffix = event === "DELETE" ? "parent_ad" : "parent_au";
		db.exec(
			`CREATE TEMP TRIGGER ${base}_admission_${suffix} AFTER ${event} ON memories BEGIN UPDATE ${store} SET id=id WHERE source_type='memory' AND source_id=old.id; END`,
		);
	}
	db.exec(
		`CREATE TEMP TRIGGER ${base}_admission_job_ai AFTER INSERT ON org_jobs WHEN new.kind='classify' AND new.status IN ('pending','running') AND json_extract(new.params_json,'$.target.kind')='memory' BEGIN UPDATE ${store} SET id=id WHERE source_type='memory' AND source_id=json_extract(new.params_json,'$.target.id') AND agent_id=json_extract(new.params_json,'$.target.agentId'); END`,
	);
	cache.set(base, version());
	return available;
}
function syncVectorAdmission(
	db: MigrationDb,
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
	id: string,
	vector?: Float32Array,
): void {
	if (!prepareVectorAdmissionWriter(db, base, store)) return;
	if (vector !== undefined)
		cachedStatement(db, "INSERT OR REPLACE INTO _vector_admission_override VALUES(?,?)").run(id, vector);
	try {
		cachedStatement(db, `UPDATE ${store} SET id=id WHERE id=?`).run(id);
	} finally {
		cachedStatement(db, "DELETE FROM _vector_admission_override WHERE id=?").run(id);
	}
}
export function bindVectorAdmissionWriters(
	db: MigrationDb,
	selection?: { readonly projection: VectorProjectionBase; readonly embeddings: "embeddings" | "embeddings_staging" },
	initialize = true,
): void {
	if (!shardSchema(db).tables.has("vector_shard_repairs")) return;
	for (const row of db.prepare("SELECT projection,store FROM vector_shard_repairs ORDER BY projection LIMIT 3").all()) {
		if (
			(row.projection !== "vec_embeddings" && row.projection !== "vec_embeddings_staging") ||
			(row.store !== "embeddings" && row.store !== "embeddings_staging")
		)
			throw new Error("vector_projection_binding_invalid");
		const store =
			selection === undefined
				? row.store
				: row.projection === selection.projection
					? selection.embeddings
					: selection.embeddings === "embeddings"
						? "embeddings_staging"
						: "embeddings";
		prepareVectorAdmissionWriter(db, row.projection, store, initialize);
	}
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
	const state = db
		.prepare(
			"SELECT phase,active_slot,active_generation,job_id,building_generation FROM vector_shard_repairs WHERE projection=?",
		)
		.get(base);
	if (!state || typeof state.active_generation !== "number") throw new Error("vector_repair_marker_missing");
	if (jobId !== null && state.job_id === jobId && typeof state.building_generation === "number") return;
	if (state.phase !== "ready" && state.phase !== "pending") {
		if (state.job_id === jobId) return;
		throw new Error("vector_repair_busy");
	}
	const definition = shardSchema(db).tables.get(base);
	const dims = definition ? /embedding\s+FLOAT\[(\d+)\]/i.exec(definition)?.[1] : undefined;
	if (!dims) throw new Error("vector_projection_unavailable");
	if (jobId !== null && (state.phase !== "ready" || state.active_generation < 1)) throw new Error("vector_repair_busy");
	if (jobId !== null) {
		prepareVectorAdmissionWriter(db, base, store);
		if (db.prepare("SELECT phase FROM vector_shard_repairs WHERE projection=?").get(base)?.phase !== "ready")
			throw new Error("vector_repair_busy");
	}
	const slot = state.active_slot === 1 ? 1 : 0;
	const table = `${base}__admission_${jobId === null ? 1 - slot : slot}`;
	if (jobId === null) {
		db.exec(`DROP TABLE IF EXISTS ${table}`);
		db.exec(
			`CREATE VIRTUAL TABLE ${table} USING vec0(id TEXT PRIMARY KEY,admission INTEGER partition key,embedding FLOAT[${dims}] distance_metric=cosine,chunk_size=64)`,
		);
	}
	db.prepare(
		"UPDATE vector_shard_repairs SET phase=CASE WHEN ? IS NULL THEN 'copying' ELSE 'pending' END,store=?,active_generation=MAX(active_generation,1),building_generation=MAX(active_generation,last_generation)+1,last_generation=MAX(active_generation,last_generation)+1,cursor='',job_id=? WHERE projection=?",
	).run(jobId, store, jobId, base);
	prepareVectorAdmissionWriter(db, base, store);
}
export function stepVectorAdmissionRepairInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	limit = 100,
	deadline = performance.now() + 20,
): { phase: string; updated: number } {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(deadline))
		throw new Error("vector_repair_batch_limit");
	const state = cachedStatement(db, "SELECT * FROM vector_shard_repairs WHERE projection=?").get(base);
	if (
		!state ||
		(state.store !== "embeddings" && state.store !== "embeddings_staging") ||
		typeof state.building_generation !== "number" ||
		typeof state.cursor !== "string"
	)
		throw new Error("vector_repair_not_started");
	const turnDeadline = state.job_id === null ? Number.POSITIVE_INFINITY : Math.min(deadline, performance.now() + 20);
	const store = state.store;
	const repairCursor = state.cursor;
	const generation = state.building_generation;
	prepareVectorAdmissionWriter(db, base, store);
	const slot = state.active_slot === 1 ? 1 : 0;
	const table = `${base}__admission_${state.job_id === null ? 1 - slot : slot}`;
	const previous = `${base}__admission_${slot}`;
	const fallback = shardSchema(db).tables.has(previous) ? previous : base;
	const dimensions = /embedding\s+FLOAT\[(\d+)\]/i.exec(shardSchema(db).tables.get(base) ?? "")?.[1];
	if (!dimensions) throw new Error("vector_projection_unavailable");
	const vectorBytes = Number(dimensions) * 4;
	const projectable = (rows: string) =>
		`SELECT r.* FROM (${rows}) r JOIN ${store} _projectable ON _projectable.id=r.id WHERE length(_projectable.vector)=${vectorBytes}`;
	db.exec("CREATE TEMP TABLE IF NOT EXISTS _vector_admission_wanted(id TEXT PRIMARY KEY)");
	const enroll = (id: string): boolean => {
		if (state.job_id === null) return false;
		const rows = vectorAdmissionRowsSql(store, "candidate.id", base);
		const parts = cachedStatement(
			db,
			`SELECT DISTINCT m.partition_id FROM org_jobs j CROSS JOIN ${store} candidate CROSS JOIN vector_shard_members m CROSS JOIN vector_shard_keys k WHERE j.id=? AND candidate.id=? AND candidate.agent_id=json_extract(j.params_json,'$.target.agentId') AND m.projection=? AND m.embedding_id=candidate.id AND k.id=m.partition_id AND k.retired_generation IS NULL AND k.generation<=? AND NOT EXISTS(SELECT 1 FROM vector_shard_repair_partitions p WHERE p.projection=? AND p.generation=? AND p.partition_id=m.partition_id) AND EXISTS(SELECT 1 FROM (${rows}) r,json_each(r.in_flight_jobs) labels WHERE labels.value=j.id) LIMIT 4097`,
		).all(state.job_id, id, base, state.active_generation, base, generation);
		for (const part of parts)
			cachedStatement(db, "INSERT OR IGNORE INTO vector_shard_repair_partitions VALUES(?,?,?)").run(
				base,
				generation,
				part.partition_id,
			);
		if (
			parts.length &&
			cachedStatement(
				db,
				"SELECT count(*) n FROM (SELECT 1 FROM vector_shard_repair_partitions WHERE projection=? AND generation=? LIMIT 4097)",
			).get(base, generation)?.n === 4097
		)
			throw new VectorAdmissionLimitError("vector_shard_fanout_limit");
		return parts.length > 0;
	};
	if (state.phase === "pending" && state.job_id !== null) {
		const page = cachedStatement(
			db,
			`SELECT candidate.id,candidate.rowid scan_rowid FROM ${store} candidate WHERE candidate.agent_id=(SELECT json_extract(params_json,'$.target.agentId') FROM org_jobs WHERE id=?) AND candidate.rowid>CAST(? AS INTEGER) ORDER BY candidate.rowid LIMIT ?`,
		).all(state.job_id, state.cursor, limit);
		let updated = 0;
		let cursor = state.cursor;
		for (const row of page) {
			if (updated > 0 && performance.now() >= turnDeadline) break;
			if (typeof row.id !== "string" || typeof row.scan_rowid !== "number")
				throw new Error("vector_repair_cursor_invalid");
			enroll(row.id);
			cursor = String(row.scan_rowid);
			updated++;
		}
		const phase = updated === page.length && page.length < limit ? "copying" : "pending";
		cachedStatement(db, "UPDATE vector_shard_repairs SET phase=?,cursor=? WHERE projection=?").run(
			phase,
			phase === "copying" ? "" : cursor,
			base,
		);
		return { phase, updated };
	}
	const move = (id: string) => {
		if (
			state.job_id !== null &&
			!cachedStatement(
				db,
				"SELECT 1 FROM vector_shard_members m JOIN vector_shard_repair_partitions p ON p.partition_id=m.partition_id JOIN vector_shard_keys k ON k.id=m.partition_id WHERE p.projection=? AND p.generation=? AND m.embedding_id=? AND k.retired_generation IS NULL LIMIT 1",
			).get(base, generation, id)
		) {
			cachedStatement(db, `DELETE FROM ${table} WHERE id=json_array(?,?)`).run(id, generation);
			cachedStatement(
				db,
				"DELETE FROM vector_shard_members WHERE projection=? AND generation=? AND embedding_id=?",
			).run(base, generation, id);
			cachedStatement(
				db,
				"DELETE FROM vector_shard_unresolved WHERE projection=? AND generation=? AND embedding_id=?",
			).run(base, generation, id);
			return;
		}
		cachedStatement(db, "DELETE FROM _vector_admission_wanted").run();
		cachedStatement(db, "INSERT INTO _vector_admission_wanted VALUES(?)").run(id);
		execCached(
			db,
			vectorAdmissionMoveSql(
				base,
				store,
				table,
				"(SELECT id FROM _vector_admission_wanted)",
				generation,
				true,
				fallback,
				vectorBytes,
			),
		);
		const member = cachedStatement(
			db,
			"SELECT 1 found FROM vector_shard_members WHERE projection=? AND generation=? AND embedding_id=?",
		).get(base, state.building_generation, id);
		if (!member) {
			const valid = cachedStatement(
				db,
				`SELECT 1 found FROM (${projectable(vectorAdmissionRowsSql(store, "?", base))})`,
			).get(id);
			if (valid) throw new Error("vector_repair_payload_missing");
			cachedStatement(db, "INSERT OR IGNORE INTO vector_shard_unresolved VALUES(?,?,?)").run(
				base,
				state.building_generation,
				id,
			);
		} else
			cachedStatement(
				db,
				"DELETE FROM vector_shard_unresolved WHERE projection=? AND generation=? AND embedding_id=?",
			).run(base, state.building_generation, id);
	};
	let partition: number | null = null;
	let savedCursor = state.cursor;
	const checkpointPath = `$.vectorPreparationCursor.${base}`;
	const readPage = () => {
		if (state.job_id === null)
			return cachedStatement(db, `SELECT id FROM ${store} WHERE id>? ORDER BY id LIMIT ?`).all(state.cursor, limit);
		const version = cachedStatement(db, "SELECT json_extract(progress_json,?) version FROM org_jobs WHERE id=?").get(
			checkpointPath,
			state.job_id,
		);
		let checkpoint = { partition: 0, id: "" };
		if (version?.version === 1 && state.cursor !== "") {
			const parsed: unknown = JSON.parse(repairCursor);
			if (
				typeof parsed !== "object" ||
				parsed === null ||
				!("partition" in parsed) ||
				!("id" in parsed) ||
				typeof parsed.partition !== "number" ||
				!Number.isSafeInteger(parsed.partition) ||
				parsed.partition < 0 ||
				typeof parsed.id !== "string"
			)
				throw new Error("vector_repair_cursor_invalid");
			checkpoint = { partition: parsed.partition, id: parsed.id };
		}
		const next = cachedStatement(
			db,
			"SELECT partition_id FROM vector_shard_repair_partitions WHERE projection=? AND generation=? AND partition_id>=? ORDER BY partition_id LIMIT 1",
		).get(base, generation, checkpoint.partition);
		if (!next) return [];
		if (typeof next.partition_id !== "number") throw new Error("vector_repair_cursor_invalid");
		partition = next.partition_id;
		return cachedStatement(
			db,
			`SELECT m.embedding_id id FROM vector_shard_members m INDEXED BY idx_vector_shard_members_partition JOIN vector_shard_keys k ON k.id=m.partition_id JOIN ${store} e ON e.id=m.embedding_id WHERE m.partition_id=? AND m.embedding_id>? AND k.retired_generation IS NULL ORDER BY m.embedding_id LIMIT ?`,
		).all(partition, partition === checkpoint.partition ? checkpoint.id : "", limit);
	};
	const checkpointPage = (cursor: string, updated: number, length: number): boolean => {
		if (state.job_id === null) {
			savedCursor = cursor;
			return updated === length && length < limit;
		}
		if (partition === null) {
			savedCursor = "";
			return true;
		}
		const finished = updated === length && length < limit;
		savedCursor = JSON.stringify({ partition: finished ? partition + 1 : partition, id: finished ? "" : cursor });
		cachedStatement(
			db,
			"UPDATE org_jobs SET progress_json=json_set(json_remove(COALESCE(progress_json,'{}'),'$.vectorPreparation'),?,1) WHERE id=?",
		).run(checkpointPath, state.job_id);
		return false;
	};
	if (state.phase === "copying") {
		const page = readPage();
		let updated = 0;
		let cursor = state.cursor;
		for (const row of page) {
			if (updated > 0 && performance.now() >= turnDeadline) break;
			if (typeof row.id !== "string") throw new Error("vector_repair_cursor_invalid");
			move(row.id);
			cursor = row.id;
			updated++;
		}
		const phase = checkpointPage(cursor, updated, page.length) ? "verify" : "copying";
		cachedStatement(db, "UPDATE vector_shard_repairs SET phase=?,cursor=? WHERE projection=?").run(
			phase,
			phase === "verify" ? "" : savedCursor,
			base,
		);
		return { phase, updated };
	}
	const dirty = cachedStatement(
		db,
		"SELECT embedding_id FROM vector_shard_dirty WHERE projection=? AND generation=? ORDER BY embedding_id LIMIT ?",
	).all(base, state.building_generation, limit);
	if (dirty.length) {
		let updated = 0;
		for (const row of dirty) {
			if (updated > 0 && performance.now() >= turnDeadline) break;
			if (typeof row.embedding_id !== "string") throw new Error("vector_repair_cursor_invalid");
			move(row.embedding_id);
			cachedStatement(db, "DELETE FROM vector_shard_dirty WHERE projection=? AND generation=? AND embedding_id=?").run(
				base,
				state.building_generation,
				row.embedding_id,
			);
			updated++;
		}
		cachedStatement(db, "UPDATE vector_shard_repairs SET phase='verify',cursor='' WHERE projection=?").run(base);
		return { phase: "verify", updated };
	}
	if (state.phase === "prepared") return { phase: "prepared", updated: 0 };
	if (state.phase !== "verify") throw new Error("vector_repair_invalid_phase");
	const page = readPage();
	let updated = 0;
	let cursor = state.cursor;
	for (const row of page) {
		if (updated > 0 && performance.now() >= turnDeadline) break;
		if (typeof row.id !== "string") throw new Error("vector_repair_cursor_invalid");
		cursor = row.id;
		updated++;
		{
			const applicable = `SELECT id FROM org_jobs WHERE (kind='classify' AND status IN ('pending','running','failed')) OR (kind='classify-preparing' AND id=(SELECT job_id FROM vector_shard_repairs WHERE projection='${base}'))`;
			const admission = (alias: string) =>
				`json_array(${alias}.agent_id,${alias}.visibility,${alias}.project,${alias}.compartment_id,${alias}.embedding_compartment_id,json((SELECT json_group_array(value) FROM (SELECT value FROM json_each(${alias}.in_flight_jobs) WHERE value IN (${applicable}) ORDER BY value))),${alias}.recall_kind)`;
			const valid = cachedStatement(
				db,
				`SELECT ${admission("r")} admission FROM (${projectable(vectorAdmissionRowsSql(store, "?", base))}) r`,
			).get(row.id);
			if (!valid) continue;
			const projected = cachedStatement(
				db,
				`SELECT ${admission("k")} admission FROM vector_shard_members m JOIN vector_shard_keys k ON k.id=m.partition_id JOIN ${table}_rowids v ON v.id=json_array(m.embedding_id,m.generation) WHERE m.projection=? AND m.generation=? AND m.embedding_id=?`,
			).get(base, state.building_generation, row.id);
			if (projected?.admission !== valid.admission) throw new Error("vector_repair_verification_failed");
		}
	}
	const phase = checkpointPage(cursor, updated, page.length) ? "prepared" : "verify";
	cachedStatement(db, "UPDATE vector_shard_repairs SET phase=?,cursor=? WHERE projection=?").run(
		phase,
		savedCursor,
		base,
	);
	return { phase, updated };
}
export function cancelVectorAdmissionRepairInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	jobId: string,
): { phase: "cancelling" | "ready"; updated: number } {
	const state = db
		.prepare(
			"SELECT store,active_slot,active_generation,building_generation FROM vector_shard_repairs WHERE projection=? AND job_id=?",
		)
		.get(base, jobId);
	if (!state) return { phase: "ready", updated: 0 };
	if (
		(state.store !== "embeddings" && state.store !== "embeddings_staging") ||
		typeof state.building_generation !== "number" ||
		typeof state.active_generation !== "number" ||
		state.building_generation <= state.active_generation
	)
		throw Error("vector_cancel_generation_invalid");
	const generation = state.building_generation,
		table = `${base}__admission_${state.active_slot === 1 ? 1 : 0}`;
	const rows = db
		.prepare(
			"SELECT embedding_id FROM vector_shard_members WHERE projection=? AND generation=? ORDER BY embedding_id LIMIT 100",
		)
		.all(base, generation);
	for (const row of rows) {
		if (typeof row.embedding_id !== "string") throw Error("vector_cancel_member_invalid");
		db.prepare(`DELETE FROM ${table} WHERE id=json_array(?,?)`).run(row.embedding_id, generation);
		db.prepare("DELETE FROM vector_shard_members WHERE projection=? AND generation=? AND embedding_id=?").run(
			base,
			generation,
			row.embedding_id,
		);
	}
	for (const journal of ["vector_shard_dirty", "vector_shard_unresolved"] as const)
		db.prepare(
			`DELETE FROM ${journal} WHERE projection=? AND generation=? AND embedding_id IN(SELECT embedding_id FROM ${journal} WHERE projection=? AND generation=? LIMIT 100)`,
		).run(base, generation, base, generation);
	db.prepare(
		"DELETE FROM vector_shard_repair_partitions WHERE projection=? AND generation=? AND partition_id IN(SELECT partition_id FROM vector_shard_repair_partitions WHERE projection=? AND generation=? LIMIT 100)",
	).run(base, generation, base, generation);
	db.prepare(
		"DELETE FROM vector_shard_keys WHERE id IN(SELECT id FROM vector_shard_keys WHERE projection=? AND generation=? AND row_count=0 LIMIT 100)",
	).run(base, generation);
	for (const remaining of [
		"vector_shard_members",
		"vector_shard_dirty",
		"vector_shard_unresolved",
		"vector_shard_repair_partitions",
		"vector_shard_keys",
	] as const)
		if (db.prepare(`SELECT 1 FROM ${remaining} WHERE projection=? AND generation=? LIMIT 1`).get(base, generation))
			return { phase: "cancelling", updated: rows.length };
	db.prepare(
		"UPDATE vector_shard_repairs SET phase='ready',building_generation=NULL,job_id=NULL,cursor='' WHERE projection=? AND job_id=?",
	).run(base, jobId);
	prepareVectorAdmissionWriter(db, base, state.store);
	return { phase: "ready", updated: rows.length };
}

export function publishVectorAdmissionRepairInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	jobId: string | null = null,
): void {
	const state = db.prepare("SELECT * FROM vector_shard_repairs WHERE projection=?").get(base);
	if (
		state?.phase !== "prepared" ||
		state.job_id !== jobId ||
		typeof state.building_generation !== "number" ||
		(state.store !== "embeddings" && state.store !== "embeddings_staging")
	)
		throw new Error("vector_repair_not_prepared");
	if (
		db
			.prepare("SELECT 1 FROM vector_shard_dirty WHERE projection=? AND generation=? LIMIT 1")
			.get(base, state.building_generation)
	)
		throw new Error("vector_repair_changed_after_verification");
	db.prepare(
		"UPDATE vector_shard_keys SET retired_generation=? WHERE projection=? AND generation<? AND retired_generation IS NULL AND (? IS NULL OR id IN(SELECT partition_id FROM vector_shard_repair_partitions WHERE projection=? AND generation=?))",
	).run(state.building_generation, base, state.building_generation, jobId, base, state.building_generation);
	if (jobId !== null)
		db.prepare(
			"UPDATE org_jobs SET kind=CASE kind WHEN 'classify-preparing' THEN 'classify' WHEN 'unclassify-preparing' THEN 'unclassify' ELSE kind END WHERE id=?",
		).run(jobId);
	db.prepare(
		"UPDATE vector_shard_repairs SET phase='ready',active_slot=CASE WHEN job_id IS NULL THEN 1-active_slot ELSE active_slot END,active_generation=building_generation,building_generation=NULL,cursor='',job_id=NULL WHERE projection=?",
	).run(base);
	prepareVectorAdmissionWriter(db, base, state.store);
}

export function vectorAdmissionProjectionReady(
	db: MigrationDb,
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
): boolean {
	const schema = shardSchema(db);
	if (!schema.tables.has("vector_shard_repairs")) return false;
	const state = db
		.prepare(
			"SELECT phase,store,source_root,job_id,active_slot,active_generation FROM vector_shard_repairs WHERE projection=?",
		)
		.get(base);
	if (
		state?.phase !== "ready" ||
		state.job_id !== null ||
		state.store !== store ||
		typeof state.active_generation !== "number" ||
		state.active_generation < 1
	)
		return false;
	if (
		state.source_root !==
		db.prepare("SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'").get(store)?.rootpage
	)
		return false;
	const dimensions = schema.tables.get(base)?.match(/embedding\s+FLOAT\[(\d+)\]/i)?.[1];
	const admission = schema.tables.get(`${base}__admission_${state.active_slot === 1 ? 1 : 0}`);
	return dimensions !== undefined && admission?.match(/embedding\s+FLOAT\[(\d+)\]/i)?.[1] === dimensions;
}

export function repairVectorAdmissionStepInTx(
	db: MigrationDb,
	base: VectorProjectionBase,
	store: "embeddings" | "embeddings_staging",
): { phase: string; updated: number } {
	if (!shardSchema(db).tables.has("vector_shard_repairs") || !shardSchema(db).tables.has(base))
		return { phase: "unavailable", updated: 0 };
	prepareVectorAdmissionWriter(db, base, store);
	const state = db.prepare("SELECT phase,job_id FROM vector_shard_repairs WHERE projection=?").get(base);
	if (!state) throw new Error("vector_repair_marker_missing");
	if (state.job_id !== null) return { phase: "busy", updated: 0 };
	if (state.phase === "ready") return { phase: "ready", updated: 0 };
	if (state.phase === "pending") {
		beginVectorAdmissionRepairInTx(db, base, store);
		return { phase: "copying", updated: 0 };
	}
	if (state.phase === "prepared") {
		publishVectorAdmissionRepairInTx(db, base);
		return { phase: "ready", updated: 0 };
	}
	return stepVectorAdmissionRepairInTx(db, base);
}

const FTS_STATEMENT_CACHE = 128;
function ftsPartitionTable(base: FtsBase, id: number): string {
	if (!Number.isSafeInteger(id) || id < 1) throw new Error("invalid_fts_admission_key");
	return `${base}__admission_${id}`;
}
const ftsProjectionColumns = new WeakMap<MigrationDb, Map<string, Set<string>>>();
function ftsColumns(db: MigrationDb, table: string): Set<string> {
	let cache = ftsProjectionColumns.get(db);
	if (!cache) {
		cache = new Map();
		ftsProjectionColumns.set(db, cache);
	}
	let columns = cache.get(table);
	if (!columns) {
		columns = new Set(
			db
				.prepare(`PRAGMA table_info(${table})`)
				.all()
				.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
		);
		cache.set(table, columns);
	}
	return columns;
}
function ftsAdmissionRowsSql(
	db: MigrationDb,
	base: FtsBase,
	condition: string,
	job = "NULL",
	jobsIdle = false,
): string {
	const { table, columns } = SOURCES[base];
	const fields = ftsColumns(db, table);
	const hints = base === "memory_hints_fts";
	const parent = hints ? "m" : "r";
	const parentFields = hints ? ftsColumns(db, "memories") : fields;
	const ownJobs = inFlightClassificationJobsSql(
		"r",
		{
			memory: base === "memories_fts" ? "id" : hints ? "memory_id" : null,
			session: fields.has("session_key") ? "session_key" : base === "memories_fts" ? "source_id" : null,
			source: fields.has("source_id") ? "source_id" : null,
		},
		job === "NULL" ? undefined : job,
	);
	const jobs =
		jobsIdle ||
		!ftsColumns(db, "org_jobs").has("params_json") ||
		!ftsColumns(db, "classification_assignments").has("agent_id")
			? "'[]'"
			: hints
				? `(SELECT json_group_array(value) FROM (SELECT value FROM json_each(${ownJobs}) UNION SELECT value FROM json_each(${inFlightClassificationJobsSql("m", undefined, job === "NULL" ? undefined : job)}) ORDER BY value))`
				: ownJobs;
	const visibility = parentFields.has("visibility")
		? `CASE WHEN ${parent}.visibility='global' THEN 'global' WHEN ${parent}.visibility='archived' THEN 'archived' ELSE 'private' END`
		: "'global'";
	return `SELECT r.rowid,${columns.map((c) => `r.${c}`).join(",")},r.agent_id,${visibility} visibility,${parentFields.has("project") ? `${parent}.project` : "NULL"} project,${parent}.compartment_id,r.compartment_id embedding_compartment_id,${jobs} in_flight_jobs,0 recall_kind FROM ${table} r${hints ? " JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id" : ""}${job === "NULL" ? "" : ` JOIN fts_shard_repairs _fts_build ON _fts_build.base='${base}'`} WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (${condition})`;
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
	const columns = SOURCES[base].columns;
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
function ftsPendingRowsSql(db: MigrationDb, base: FtsBase, condition: string): string {
	const fields = "fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs";
	return `INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,${fields}) SELECT '${base}',r.rowid,${vectorAdmissionFingerprint("r")},r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (${ftsAdmissionRowsSql(db, base, condition)}) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,${fields}) SELECT m.base,m.rowid,${fields
		.split(",")
		.map((c) => `k.${c}`)
		.join(
			",",
		)} FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='${base}' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='${base}' AND (${condition})) ON CONFLICT(base,rowid,fingerprint) DO NOTHING;`;
}
function ftsSourceReady(db: MigrationDb, base: FtsBase): boolean {
	const source = ftsColumns(db, SOURCES[base].table);
	return (
		[...SOURCES[base].columns, "agent_id", "compartment_id"].every((column) => source.has(column)) &&
		(base !== "memory_hints_fts" ||
			(source.has("memory_id") &&
				["id", "agent_id", "compartment_id"].every((column) => ftsColumns(db, "memories").has(column))))
	);
}
export function initializeFtsPartitionRepairs(db: MigrationDb): void {
	if (
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_pending'").get() ||
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_repairs'").get()
	)
		return;
	ftsProjectionColumns.delete(db);
	for (const base of FTS_BASES) {
		const { table } = SOURCES[base];
		const root = db.prepare("SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'").get(table)?.rootpage;
		const state = db.prepare("SELECT active_generation,source_root FROM fts_shard_repairs WHERE base=?").get(base);
		if (
			!state ||
			typeof root !== "number" ||
			!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(base) ||
			!ftsSourceReady(db, base)
		)
			continue;
		if (state.active_generation !== 0 && state.source_root === root) continue;
		ftsProjectionColumns.delete(db);
		db.exec(
			`INSERT OR IGNORE INTO fts_shard_dirty SELECT '${base}',rowid FROM ${table};INSERT OR IGNORE INTO fts_shard_dirty SELECT base,rowid FROM fts_shard_members WHERE base='${base}';`,
		);
		db.exec(ftsPendingRowsSql(db, base, "1"));
		db.prepare("UPDATE fts_shard_keys SET retired_generation=0 WHERE base=?").run(base);
		db.prepare(
			"UPDATE fts_shard_repairs SET source_root=?,phase='ready',last_generation=last_generation+1,active_generation=last_generation+1,building_generation=NULL,job_id=NULL,cursor=0,partition_cursor=0 WHERE base=?",
		).run(root, base);
	}
}
function ftsAdmissionTriggers(db: MigrationDb): Map<string, string> {
	ftsProjectionColumns.delete(db);
	const triggers = new Map<string, string>();
	const dirty = (rows: string) =>
		`INSERT INTO fts_shard_dirty(base,rowid) ${rows} ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;`;
	for (const base of FTS_BASES) {
		const { table } = SOURCES[base];
		if (
			!db.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(table) ||
			!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(base) ||
			!ftsSourceReady(db, base)
		)
			continue;
		const updateColumns = [
			...SOURCES[base].columns,
			"id",
			"agent_id",
			"visibility",
			"project",
			"compartment_id",
			"memory_id",
			"source_id",
			"session_key",
		].filter((column) => ftsColumns(db, table).has(column));
		for (const [suffix, event, rows] of [
			["ai", "INSERT", ["new"]],
			["au", `UPDATE OF rowid,${[...new Set(updateColumns)].join(",")}`, ["old", "new"]],
			["ad", "DELETE", ["old"]],
		] as const) {
			const name = `fts_admission_${base}_${suffix}`;
			const changed = rows.map((row) => `${row}.rowid`).join(",");
			triggers.set(
				name,
				`CREATE TRIGGER ${name} AFTER ${event} ON ${table} BEGIN ${rows.map((row) => dirty(`VALUES('${base}',${row}.rowid)`)).join("")}${ftsPendingRowsSql(db, base, `r.rowid IN (${changed})`)} END`,
			);
		}
		if (base !== "memory_hints_fts") continue;
		for (const [suffix, event, parent] of [
			["parent_ai", "INSERT", "memory_id=new.id AND agent_id=new.agent_id"],
			[
				"parent_au",
				"UPDATE OF id,agent_id,visibility,project,compartment_id,source_id",
				"(memory_id=new.id AND agent_id=new.agent_id) OR (memory_id=old.id AND agent_id=old.agent_id)",
			],
			["parent_ad", "DELETE", "memory_id=old.id AND agent_id=old.agent_id"],
		] as const) {
			const name = `fts_admission_${base}_${suffix}`;
			const children = `SELECT rowid FROM memory_hints WHERE ${parent}`;
			triggers.set(
				name,
				`CREATE TRIGGER ${name} AFTER ${event} ON memories BEGIN ${dirty(`SELECT '${base}',rowid FROM memory_hints WHERE ${parent}`)}${ftsPendingRowsSql(db, base, `r.rowid IN (${children})`)} END`,
			);
		}
	}
	return triggers;
}
export function installFtsAdmissionTriggers(db: MigrationDb): void {
	if (
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_repairs'").get() ||
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_pending'").get() ||
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_dirty'").get()
	)
		return;
	const expected = ftsAdmissionTriggers(db);
	const installed = new Map(
		db
			.prepare(
				"SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'fts\\_admission\\_%' ESCAPE '\\'",
			)
			.all()
			.flatMap((row) => (typeof row.name === "string" ? [[row.name, row.sql] as const] : [])),
	);
	for (const name of installed.keys())
		if (!expected.has(name)) {
			if (!/^\w+$/.test(name)) throw new Error("Invalid trigger name");
			db.exec(`DROP TRIGGER ${name}`);
		}
	for (const [name, sql] of expected) {
		if (installed.get(name) === sql) continue;
		db.exec(`DROP TRIGGER IF EXISTS ${name}`);
		db.exec(sql);
	}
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
	if (
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_repairs'").get() ||
		!db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_pending'").get()
	)
		return;
	initializeFtsPartitionRepairs(db);
	installFtsAdmissionTriggers(db);
	db.exec(
		"CREATE TEMP TABLE IF NOT EXISTS fts_admission_turn_dirty(base TEXT NOT NULL,rowid INTEGER NOT NULL,PRIMARY KEY(base,rowid))",
	);
	for (const event of ["INSERT", "UPDATE"] as const)
		db.exec(
			`CREATE TEMP TRIGGER IF NOT EXISTS fts_admission_turn_dirty_${event.toLowerCase()} AFTER ${event} ON main.fts_shard_dirty BEGIN INSERT INTO fts_admission_turn_dirty VALUES(new.base,new.rowid) ON CONFLICT(base,rowid) DO NOTHING; END`,
		);
}
export function synchronizeFtsAdmissionWritesInTx(
	db: MigrationDb,
	repairBase?: FtsBase,
	limit = 100,
	deadline = performance.now() + 100,
	agentId?: string,
): number {
	const rows =
		repairBase === undefined
			? ftsStatement(db, "SELECT base,rowid FROM fts_admission_turn_dirty LIMIT 101").all()
			: agentId === undefined
				? ftsStatement(db, "SELECT base,rowid FROM fts_shard_dirty WHERE base=? ORDER BY rowid LIMIT ?").all(
						repairBase,
						limit,
					)
				: ftsStatement(
						db,
						"SELECT DISTINCT base,rowid FROM fts_shard_pending_rows WHERE base=? AND agent_id=? ORDER BY rowid LIMIT ?",
					).all(repairBase, agentId, limit);
	if (rows.length === 0) return 0;
	if (repairBase === undefined) db.exec("DELETE FROM fts_admission_turn_dirty");
	if (rows.length > 100) return 0;
	let updated = 0;
	for (const row of rows) {
		if (performance.now() >= deadline) break;
		const base = FTS_BASES.find((base) => base === row.base);
		if (!base || typeof row.rowid !== "number") throw new Error("invalid_fts_dirty_row");
		const state = ftsStatement(db, "SELECT * FROM fts_shard_repairs WHERE base=?").get(base);
		if (!state || typeof state.active_generation !== "number") throw new Error("fts_repair_marker_missing");
		const live = ftsStatement(
			db,
			"SELECT m.generation,m.partition_id,k.retired_generation FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND m.rowid=?",
		).all(base, row.rowid);
		const cohort = (partition: unknown) =>
			Boolean(
				ftsStatement(
					db,
					"SELECT 1 FROM fts_shard_repair_partitions WHERE base=? AND generation=? AND partition_id=?",
				).get(base, state.building_generation, partition),
			);
		const affected =
			state.job_id !== null &&
			live.some(
				(member) =>
					member.retired_generation === null &&
					member.generation !== state.building_generation &&
					cohort(member.partition_id),
			);
		for (const member of live) {
			if (typeof member.generation !== "number") throw new Error("invalid_fts_admission_key");
			removeFtsMember(db, base, member.generation, row.rowid);
		}
		if (state.active_generation > 0) moveFtsMember(db, base, state.active_generation, row.rowid, false);
		if (typeof state.building_generation === "number") {
			if (state.job_id === null) moveFtsMember(db, base, state.building_generation, row.rowid, true);
			else {
				const current = ftsStatement(
					db,
					"SELECT m.partition_id FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base=? AND m.rowid=? AND k.retired_generation IS NULL AND k.generation<=?",
				).get(base, row.rowid, state.active_generation);
				const candidate = ftsStatement(
					db,
					`SELECT r.in_flight_jobs FROM (${ftsAdmissionRowsSql(db, base, "r.rowid=?", "_fts_build.job_id")}) r`,
				).get(row.rowid)?.in_flight_jobs;
				const jobs: unknown = typeof candidate === "string" ? JSON.parse(candidate) : [];
				const targeted = Array.isArray(jobs) && jobs.includes(state.job_id);
				if (current && (affected || targeted) && !cohort(current.partition_id)) {
					ftsStatement(
						db,
						"INSERT OR IGNORE INTO fts_shard_repair_partitions(base,generation,partition_id) VALUES(?,?,?)",
					).run(base, state.building_generation, current.partition_id);
					ftsStatement(db, "UPDATE fts_shard_repairs SET phase='enroll',cursor=0,partition_cursor=0 WHERE base=?").run(
						base,
					);
				}
				if (affected || targeted || (current && cohort(current.partition_id)))
					moveFtsMember(db, base, state.building_generation, row.rowid, true);
			}
		}
		ftsStatement(db, "DELETE FROM fts_shard_dirty WHERE base=? AND rowid=?").run(base, row.rowid);
		updated++;
	}
	return updated;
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
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fts_shard_keys'").get()) return 0;
	const keys = db.prepare("SELECT id,base FROM fts_shard_keys WHERE agent_id=? ORDER BY id").all(agentId);
	for (const key of keys) {
		const base = FTS_BASES.find((candidate) => candidate === key.base);
		if (typeof key.id !== "number" || !base) throw new Error("invalid_fts_admission_key");
		const members = db.prepare("SELECT generation,rowid FROM fts_shard_members WHERE partition_id=?").all(key.id);
		for (const member of members) {
			if (typeof member.generation !== "number" || typeof member.rowid !== "number")
				throw new Error("invalid_fts_admission_key");
			removeFtsMember(db, base, member.generation, member.rowid);
		}
		db.exec(`DROP TABLE ${ftsPartitionTable(base, key.id)}`);
		db.prepare("DELETE FROM fts_shard_repair_partitions WHERE base=? AND partition_id=?").run(base, key.id);
		db.prepare("DELETE FROM fts_shard_keys WHERE id=?").run(key.id);
	}
	return keys.length;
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
				.prepare(`SELECT rowid FROM ${SOURCES[base].table} WHERE rowid>? ORDER BY rowid LIMIT ?`)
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
				const columns = SOURCES[base].columns;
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
	return Boolean(
		(agentId === undefined &&
			db
				.prepare(
					"SELECT 1 FROM fts_shard_repairs r LEFT JOIN fts_shard_repairs s ON s.base=? WHERE r.base=? AND r.source_root IS NOT NULL AND r.job_id IS NULL AND s.phase IS NOT 'complete'",
				)
				.get(ftsDuplicateScanMarker(base), base)) ||
			ftsDirtyFor(db, base, agentId) ||
			db
				.prepare(
					"SELECT 1 FROM fts_shard_repairs WHERE base=? AND source_root IS NOT NULL AND job_id IS NULL AND phase!='ready'",
				)
				.get(base) ||
			db
				.prepare(
					`SELECT 1 FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL${agentId === undefined ? "" : " AND agent_id=?"} LIMIT 1`,
				)
				.get(base, ...(agentId === undefined ? [] : [agentId])),
	);
}
export function repairFtsAdmissionStepInTx(
	db: MigrationDb,
	base: FtsBase,
	limit = 100,
	deadline = performance.now() + 100,
	agentId?: string,
): { phase: string; updated: number } {
	const state = db
		.prepare(
			"SELECT phase,job_id,source_root,active_generation,building_generation FROM fts_shard_repairs WHERE base=?",
		)
		.get(base);
	if (!state || state.source_root === null) return { phase: "unavailable", updated: 0 };
	const updated = synchronizeFtsAdmissionWritesInTx(db, base, limit, deadline, agentId);
	if (updated > 0) return { phase: "copying", updated };
	if (state.job_id !== null) return { phase: "busy", updated: 0 };
	if (state.active_generation === 0 && typeof state.building_generation === "number") {
		const rows = db.prepare("SELECT rowid FROM fts_shard_dirty WHERE base=? ORDER BY rowid LIMIT ?").all(base, limit);
		let updated = 0;
		for (const row of rows) {
			if (performance.now() >= deadline) break;
			if (typeof row.rowid !== "number") throw new Error("invalid_fts_dirty_row");
			moveFtsMember(db, base, state.building_generation, row.rowid, true);
			db.prepare("DELETE FROM fts_shard_dirty WHERE base=? AND rowid=?").run(base, row.rowid);
			updated++;
		}
		if (rows.length) {
			const phase = state.phase === "copying" ? "copying" : "verify";
			if (phase === "verify")
				db.prepare("UPDATE fts_shard_repairs SET phase='verify',cursor=0,partition_cursor=0 WHERE base=?").run(base);
			return { phase, updated };
		}
	}
	if (state.phase === "ready") {
		const scanned = agentId === undefined ? scanFtsDuplicateMembersInTx(db, base, limit, deadline) : 0;
		if (scanned > 0) return { phase: "copying", updated: scanned };
		const updated = cleanupFtsAdmissionInTx(db, base, limit, deadline, agentId);
		return { phase: updated > 0 ? "copying" : "ready", updated };
	}
	if (state.phase === "pending") {
		beginFtsAdmissionRepairInTx(db, base);
		return { phase: "copying", updated: 0 };
	}
	if (state.phase === "prepared") {
		publishFtsAdmissionRepairInTx(db, base);
		return { phase: "copying", updated: 0 };
	}
	return stepFtsAdmissionRepairInTx(db, base, limit, deadline);
}
export function prepareFtsAdmissionFenceInTx(
	db: MigrationDb,
	jobId: string,
	limit: number,
	deadline: number,
): { prepared: boolean; updated: number } {
	let updated = 0;
	let agent: string | undefined;
	for (const base of FTS_BASES) {
		if (updated >= limit || performance.now() >= deadline) return { prepared: false, updated };
		let state = db.prepare("SELECT phase,job_id,source_root FROM fts_shard_repairs WHERE base=?").get(base);
		if (!state || state.source_root === null) continue;
		agent ??= ftsJobAgent(db, jobId);
		if (state.job_id === null && (state.phase !== "ready" || hasPendingFtsAdmissionRepair(db, base, agent))) {
			const result = repairFtsAdmissionStepInTx(db, base, limit - updated, deadline, agent);
			updated += result.updated;
			if (result.phase !== "ready" || hasPendingFtsAdmissionRepair(db, base, agent))
				return { prepared: false, updated };
			state = db.prepare("SELECT phase,job_id FROM fts_shard_repairs WHERE base=?").get(base);
		}
		if (state?.phase === "ready") {
			const cleaned = cleanupFtsAdmissionInTx(db, base, limit - updated, deadline, agent);
			updated += cleaned;
			if (cleaned > 0) return { prepared: false, updated };
			beginFtsAdmissionRepairInTx(db, base, jobId);
		} else if (state?.job_id !== jobId) return { prepared: false, updated };
		const result = stepFtsAdmissionRepairInTx(db, base, limit - updated, deadline);
		updated += result.updated;
		if (result.phase !== "prepared") return { prepared: false, updated };
	}
	return { prepared: true, updated };
}
export function publishFtsAdmissionFenceInTx(db: MigrationDb, jobId: string): void {
	for (const base of FTS_BASES)
		if (db.prepare("SELECT 1 FROM fts_shard_repairs WHERE base=? AND job_id=?").get(base, jobId))
			publishFtsAdmissionRepairInTx(db, base, jobId);
}
export function cancelFtsAdmissionFenceInTx(db: MigrationDb, jobId: string): boolean {
	const rows = db
		.prepare(
			"SELECT m.base,m.generation,m.rowid FROM fts_shard_repairs r JOIN fts_shard_members m ON m.base=r.base AND m.generation=r.building_generation WHERE r.job_id=? ORDER BY m.base,m.rowid LIMIT 100",
		)
		.all(jobId);
	for (const row of rows) {
		const base = FTS_BASES.find((base) => base === row.base);
		if (!base || typeof row.generation !== "number" || typeof row.rowid !== "number")
			throw new Error("invalid_fts_repair_cursor");
		removeFtsMember(db, base, row.generation, row.rowid);
	}
	if (rows.length) return false;
	const states = db
		.prepare("SELECT base,building_generation FROM fts_shard_repairs WHERE job_id=? ORDER BY base")
		.all(jobId);
	const deadline = performance.now() + 100;
	for (const state of states) {
		const base = FTS_BASES.find((base) => base === state.base);
		if (!base || typeof state.building_generation !== "number") throw new Error("invalid_fts_repair_cursor");
		db.prepare("UPDATE fts_shard_keys SET retired_generation=? WHERE base=? AND generation=?").run(
			state.building_generation,
			base,
			state.building_generation,
		);
		if (cleanupFtsAdmissionInTx(db, base, 100, deadline, ftsJobAgent(db, jobId)) > 0) return false;
		db.prepare(
			"DELETE FROM fts_shard_repair_partitions WHERE base=? AND generation=? AND partition_id IN (SELECT partition_id FROM fts_shard_repair_partitions WHERE base=? AND generation=? LIMIT 100)",
		).run(base, state.building_generation, base, state.building_generation);
		if (
			db
				.prepare("SELECT 1 FROM fts_shard_repair_partitions WHERE base=? AND generation=? LIMIT 1")
				.get(base, state.building_generation)
		)
			return false;
	}
	db.prepare(
		"UPDATE fts_shard_repairs SET phase='ready',building_generation=NULL,job_id=NULL,cursor=0,partition_cursor=0 WHERE job_id=?",
	).run(jobId);
	return true;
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
