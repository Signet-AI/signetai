import { z } from "zod";

const cell = z.object({ type: z.enum(["null", "integer", "real", "text", "blob"]), value: z.string().nullable() });
export const catalogSchema = z.object({
	userVersion: z.number().int(),
	schema: z.array(z.object({ type: z.string(), name: z.string(), tbl_name: z.string(), sql: z.string().nullable() })),
	volatile: z.record(z.string(), z.array(z.string())),
	data: z.record(z.string(), z.object({ columns: z.array(z.string()), rows: z.array(z.array(cell)) })).optional(),
});

export interface CatalogDb {
	exec(sql: string): void;
	prepare(sql: string): {
		all(...args: unknown[]): Record<string, unknown>[];
		get(...args: unknown[]): Record<string, unknown> | undefined;
		run(...args: unknown[]): unknown;
	};
}

export interface SchemaObject {
	readonly type: string;
	readonly name: string;
	readonly tbl_name: string;
	readonly sql: string | null;
}

export interface Catalog {
	readonly userVersion: number;
	readonly schema: readonly SchemaObject[];
	readonly volatile: Readonly<Record<string, readonly string[]>>;
	readonly data?: Readonly<Record<string, TableData>>;
}

export interface TableData {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly Cell[])[];
}

export interface Cell {
	readonly type: string;
	readonly value: string | null;
}

export const VOLATILE: Readonly<Record<string, readonly string[]>> = {
	schema_migrations: ["applied_at"],
	schema_migrations_audit: ["applied_at", "duration_ms"],
	agents: ["created_at", "updated_at"],
	groups: ["created_at", "updated_at"],
	task_agent_state: ["created_at", "updated_at"],
	memory_history: ["id", "created_at"],
	entity_dependency_history: ["id", "created_at"],
	memory_md_heads: ["updated_at"],
	dependency_history_compaction_state: ["updated_at"],
	memories_fts_state: ["updated_at"],
	telemetry_delivery_state: ["window_started_at"],
};

export function identifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

export function columns(db: CatalogDb, table: string): string[] {
	return db
		.prepare(`PRAGMA table_info(${identifier(table)})`)
		.all()
		.map((row) => {
			if (typeof row.name !== "string") throw new Error(`Invalid column in ${table}`);
			return row.name;
		});
}

export function schemaObjects(db: CatalogDb): SchemaObject[] {
	return db
		.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name")
		.all()
		.map((row) => {
			if (
				typeof row.type !== "string" ||
				typeof row.name !== "string" ||
				typeof row.tbl_name !== "string" ||
				!(row.sql === null || typeof row.sql === "string")
			)
				throw new Error("Invalid sqlite_schema row");
			return {
				type: row.type,
				name: row.name,
				tbl_name: row.tbl_name,
				sql: row.sql?.replace(/\s+/g, " ").trim() ?? null,
			};
		});
}

export function contentTables(db: CatalogDb): string[] {
	const shadow = new Set(
		db
			.prepare("PRAGMA table_list")
			.all()
			.filter((row) => row.type === "shadow")
			.map((row) => row.name),
	);
	const schema = schemaObjects(db);
	const vectors = schema.filter((row) => row.sql && /USING\s+vec0/i.test(row.sql)).map((row) => row.name);
	return schema
		.filter(
			(row) =>
				row.type === "table" &&
				!row.name.startsWith("sqlite_") &&
				!shadow.has(row.name) &&
				!vectors.some((base) =>
					new RegExp(`^${base}_(?:vector_chunks|metadatachunks|metadatatext|metadata)[0-9]+$`).test(row.name),
				),
		)
		.map((row) => row.name);
}

function realBits(value: number): string {
	const bytes = Buffer.alloc(8);
	bytes.writeDoubleBE(value);
	return bytes.toString("hex");
}

function tableData(db: CatalogDb, table: string, volatile: Readonly<Record<string, readonly string[]>>): TableData {
	const names = columns(db, table);
	const projection = names.flatMap((name, index) => [
		`typeof(${identifier(name)}) AS t${index}`,
		`CASE typeof(${identifier(name)}) WHEN 'blob' THEN lower(hex(${identifier(name)})) WHEN 'real' THEN ${identifier(name)} ELSE CAST(${identifier(name)} AS TEXT) END AS v${index}`,
	]);
	const rows = db
		.prepare(`SELECT ${projection.join(",")} FROM ${identifier(table)} ORDER BY ${names.map(identifier).join(",")}`)
		.all();
	return {
		columns: names,
		rows: rows
			.map((row) =>
				names.map((name, index) => {
					const type = row[`t${index}`];
					const raw = row[`v${index}`];
					const value = type === "real" && typeof raw === "number" ? realBits(raw) : raw;
					if (typeof type !== "string" || !(value === null || typeof value === "string"))
						throw new Error(`Invalid ${table}.${name}`);
					const rootTable =
						(table === "fts_shard_repairs" || table === "vector_shard_repairs") &&
						name === "source_root" &&
						type === "integer"
							? db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND rootpage=?").get(Number(value))?.name
							: undefined;
					return {
						type,
						value:
							type !== "null" && volatile[table]?.includes(name)
								? "<volatile>"
								: typeof rootTable === "string"
									? `<rootpage:${rootTable}>`
									: value,
					};
				}),
			)
			.sort((left, right) => {
				const a = JSON.stringify(left);
				const b = JSON.stringify(right);
				return a < b ? -1 : a > b ? 1 : 0;
			}),
	};
}

export function snapshot(db: CatalogDb, withData = false, volatile = VOLATILE): Catalog {
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	if (typeof version !== "number") throw new Error("Missing user_version");
	return {
		userVersion: version,
		schema: schemaObjects(db),
		volatile,
		...(withData
			? { data: Object.fromEntries(contentTables(db).map((table) => [table, tableData(db, table, volatile)])) }
			: {}),
	};
}

export function assertCatalog(actual: Catalog, expected: Catalog, label: string): void {
	if (actual.userVersion !== expected.userVersion)
		throw new Error(`${label}: PRAGMA user_version: ${actual.userVersion} != ${expected.userVersion}`);
	const actualSchema = new Map(actual.schema.map((object) => [`${object.type}:${object.name}`, object]));
	const expectedSchema = new Map(expected.schema.map((object) => [`${object.type}:${object.name}`, object]));
	for (const key of new Set([...expectedSchema.keys(), ...actualSchema.keys()])) {
		if (JSON.stringify(actualSchema.get(key)) !== JSON.stringify(expectedSchema.get(key)))
			throw new Error(
				`${label}: schema ${key}\nactual: ${JSON.stringify(actualSchema.get(key))}\nexpected: ${JSON.stringify(expectedSchema.get(key))}`,
			);
	}
	if (expected.data) {
		for (const table of new Set([...Object.keys(expected.data), ...Object.keys(actual.data ?? {})])) {
			if (JSON.stringify(actual.data?.[table]) !== JSON.stringify(expected.data[table]))
				throw new Error(
					`${label}: data ${table}\nactual: ${JSON.stringify(actual.data?.[table])}\nexpected: ${JSON.stringify(expected.data[table])}`,
				);
		}
	}
}
