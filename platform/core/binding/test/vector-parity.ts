import { activeVectorProjectionTable } from "../../src/index";

interface ParityDb {
	prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown };
}

export interface VectorParity {
	readonly rows: number;
	readonly classified: number;
	readonly missing: readonly string[];
	readonly orphaned: readonly string[];
}

function field(row: unknown, key: string): unknown {
	return typeof row === "object" && row !== null ? Reflect.get(row, key) : undefined;
}

export function vectorParity(db: ParityDb): VectorParity {
	const active = activeVectorProjectionTable(db);
	const inactive = active === "vec_embeddings" ? "vec_embeddings_staging" : "vec_embeddings";
	const tables = db
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%USING vec0%'")
		.all()
		.map((row) => String(field(row, "name")));
	const missing: string[] = [];
	const orphaned: string[] = [];
	let rows = 0;
	let classified = 0;
	for (const [store, base] of [
		["embeddings", active],
		["embeddings_staging", inactive],
	] as const) {
		const expected = new Set<string>();
		for (const row of db.prepare(`SELECT id,compartment_id FROM ${store}`).all()) {
			const compartment = field(row, "compartment_id");
			expected.add(`${compartment === null ? base : `${base}__c${compartment}`}:${field(row, "id")}`);
			rows++;
			if (compartment !== null) classified++;
		}
		const stored = new Set(
			tables
				.filter((name) => name === base || (name.startsWith(`${base}__c`) && /__c\d+$/.test(name)))
				.flatMap((name) =>
					db
						.prepare(`SELECT id FROM ${name}`)
						.all()
						.map((row) => `${name}:${field(row, "id")}`),
				),
		);
		missing.push(...[...expected].filter((entry) => !stored.has(entry)));
		orphaned.push(...[...stored].filter((entry) => !expected.has(entry)));
	}
	return { rows, classified, missing, orphaned };
}
