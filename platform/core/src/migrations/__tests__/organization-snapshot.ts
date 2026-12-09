import type { MigrationDb } from "../contract";

export function organizationRows(db: MigrationDb): Record<string, unknown> {
	const roots = new Map(
		db
			.prepare("SELECT rootpage,name FROM sqlite_master WHERE type='table'")
			.all()
			.map((row) => [row.rootpage, row.name]),
	);
	const identities = new Map(
		db
			.prepare("SELECT id,agent_id,entry_id FROM memory_head_entries")
			.all()
			.map((row) => [row.id, `head:${row.agent_id}:${row.entry_id}`]),
	);
	const normalize = (key: string, value: unknown): unknown => {
		if (value instanceof Uint8Array) return Array.from(value);
		if (typeof value === "number" && (key === "source_root" || key === "projection_root")) return roots.get(value);
		if (typeof value === "string") {
			if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:/.test(value)) return "clock";
			return identities.get(value) ?? value;
		}
		return value;
	};
	return Object.fromEntries(
		db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'schema_migrations%' ORDER BY name",
			)
			.all()
			.flatMap((row) => {
				if (typeof row.name !== "string") throw new Error("Invalid fixture table");
				if (row.name.endsWith("_fts") || row.name.includes("_fts_")) return [];
				const rows = db
					.prepare(`SELECT * FROM "${row.name}"`)
					.all()
					.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, normalize(key, value)])))
					.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
				return rows.length ? [[row.name, rows]] : [];
			}),
	);
}
