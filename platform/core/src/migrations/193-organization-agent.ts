import type { MigrationArtifacts, MigrationDb } from "./contract";

const ADDED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	organization: {
		organization_agent_id: "TEXT NOT NULL DEFAULT 'default'",
		conversion_job_id: "TEXT",
	},
	classifications: { owner_user_id: "TEXT" },
};

export const artifacts: MigrationArtifacts = {
	columns: [
		{ table: "organization", column: "organization_agent_id" },
		{ table: "organization", column: "conversion_job_id" },
		{ table: "classifications", column: "owner_user_id" },
	],
};

export function up(db: MigrationDb): void {
	for (const [table, columns] of Object.entries(ADDED)) {
		const existing = new Set(
			db
				.prepare(`PRAGMA table_info(${table})`)
				.all()
				.map((row) => row.name),
		);
		if (existing.size === 0) throw new Error(`Migration 193 requires the ${table} table`);
		for (const [column, definition] of Object.entries(columns))
			if (!existing.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
	}
}
