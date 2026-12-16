import { createMigrationDb, migrationAt } from "./fixture.ts";
const relatedToAudit = migrationAt(50);
const derivedProvenance = migrationAt(104);
import { expect, test } from "bun:test";

for (const [name, up] of [
	["related-to audit", relatedToAudit],
	["derived provenance", derivedProvenance],
] as const)
	test(`${name} accepts absent optional source tables under bun:sqlite`, () => {
		const db = createMigrationDb(":memory:");
		try {
			expect(() => up(db)).not.toThrow();
			expect(() => up(db)).not.toThrow();
		} finally {
			db.close();
		}
	});
