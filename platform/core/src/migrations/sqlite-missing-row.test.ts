import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { up as relatedToAudit } from "./050-related-to-audit";
import { up as derivedProvenance } from "./104-derived-memory-provenance";

for (const [name, up] of [
	["related-to audit", relatedToAudit],
	["derived provenance", derivedProvenance],
] as const)
	test(`${name} accepts absent optional source tables under bun:sqlite`, () => {
		const db = new Database(":memory:");
		try {
			expect(() => up(db)).not.toThrow();
			expect(() => up(db)).not.toThrow();
		} finally {
			db.close();
		}
	});
