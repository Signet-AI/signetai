import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openConnection, detectSchemaType, initializeDatabaseSchema, MIGRATIONS } from "./index.ts";

it("initializes with foreign keys enabled without enclosing migration 179 in a transaction", () => {
	const db = openConnection(":memory:", {
		networkFilesystem: false,
		deferMigrations: true,
		now: new Date().toISOString(),
	});
	try {
		db.exec("PRAGMA foreign_keys=ON");
		assert.doesNotThrow(() => initializeDatabaseSchema(db));
		assert.deepEqual(db.query("PRAGMA foreign_keys").get(), { foreign_keys: 1 });
		assert.deepEqual(db.query("SELECT MAX(version) version FROM schema_migrations").get(), {
			version: MIGRATIONS.at(-1)?.version,
		});
		assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
	} finally {
		db.close();
	}
});

describe("detectSchemaType", () => {
	it("recognizes the legacy Python schema", () => {
		assert.equal(detectSchemaType(["who", "why"]), "python");
	});

	it("recognizes the legacy CLI schema", () => {
		assert.equal(detectSchemaType(["source", "accessed_at"]), "cli-v1");
	});

	it("prioritizes the core schema when legacy columns remain", () => {
		assert.equal(
			detectSchemaType(["who", "why", "source", "accessed_at", "category", "confidence", "source_id", "vector_clock"]),
			"core",
		);
	});

	it("returns unknown for absent or unrecognized columns", () => {
		assert.equal(detectSchemaType([]), "unknown");
		assert.equal(detectSchemaType(["id", "created_at"]), "unknown");
	});
});
