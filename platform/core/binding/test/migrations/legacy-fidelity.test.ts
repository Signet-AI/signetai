import { expect, test } from "bun:test";
import { initializeDatabaseSchema } from "@signet/core-binding";
import { legacyStart } from "../reference-fixtures.ts";
import { createMigrationDb } from "./fixture.ts";

test("Python import preserves JavaScript Unicode tag trimming", () => {
	const db = createMigrationDb();
	try {
		legacyStart(db, "legacy-python");
		const points = [
			0x0009,
			0x000a,
			0x000b,
			0x000c,
			0x000d,
			0x0020,
			0x0085,
			0x00a0,
			0x1680,
			0x180e,
			...Array.from({ length: 11 }, (_, i) => 0x2000 + i),
			0x200b,
			0x2028,
			0x2029,
			0x202f,
			0x205f,
			0x3000,
			0xfeff,
			0x001c,
			0x001d,
			0x001e,
			0x001f,
		];
		const tags = points.map((point) => `${String.fromCodePoint(point)}tag${String.fromCodePoint(point)}`).join(",");
		db.prepare("UPDATE memories SET tags=?,why=NULL WHERE id=1").run(tags);
		initializeDatabaseSchema(db);
		expect(db.prepare("SELECT tags FROM memories WHERE id='migrated_1'").get()).toEqual({
			tags: JSON.stringify(tags.split(",").map((tag) => tag.trim())),
		});
	} finally {
		db.close();
	}
});
