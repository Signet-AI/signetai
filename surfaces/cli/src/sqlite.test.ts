import { expect, test } from "bun:test";
import { Database as BunDatabase } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDatabaseSchema, LATEST_SCHEMA_VERSION, open } from "@signet/core-binding";
import Database, { createCoreDatabase } from "./sqlite";

test.each([
	{ readonly: false, journal: "wal" },
	{ readonly: true, journal: "delete" },
])("CLI file connection journal policy: %j", ({ readonly, journal }) => {
	const root = mkdtempSync(join(tmpdir(), "signet-cli-journal-"));
	const path = join(root, "workspace.db");
	let db: ReturnType<typeof Database> | undefined;
	try {
		const seed = new BunDatabase(path);
		seed.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY)");
		seed.close();
		db = readonly ? Database(path, { readonly: true }) : Database(path);
		expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: journal });
	} finally {
		db?.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("direct CLI connections recursively purge dependent rows", () => {
	const db = Database(":memory:");
	try {
		db.exec(
			"CREATE TABLE chain(id INTEGER PRIMARY KEY,parent INTEGER);CREATE TRIGGER purge_child AFTER DELETE ON chain BEGIN DELETE FROM chain WHERE parent=old.id;END;INSERT INTO chain VALUES(1,NULL),(2,1),(3,2);DELETE FROM chain WHERE id=1",
		);
		expect(db.prepare("SELECT count(*) n FROM chain").get()).toEqual({ n: 0 });
		expect(db.prepare("PRAGMA recursive_triggers").get()).toEqual({ recursive_triggers: 1 });
	} finally {
		db.close();
	}
});
test("offline CLI opens preserve the native owner lock and staged schema lifecycle", () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-cli-core-"));
	const path = join(directory, "memory.db");
	try {
		const staged = createCoreDatabase(path);
		try {
			expect(staged.query("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()).toBeNull();
			expect(initializeDatabaseSchema(staged).errors).toEqual([]);
			expect(staged.query("SELECT MAX(version) version FROM schema_migrations").get()).toEqual({
				version: LATEST_SCHEMA_VERSION,
			});
		} finally {
			staged.close();
		}
		const owner = open(path, { networkFilesystem: false, now: new Date().toISOString() });
		try {
			expect(() => Database(path)).toThrow(/lock/i);
			const reader = Database(path, { readonly: true });
			try {
				expect(reader.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
				expect(() => reader.exec("DELETE FROM memories")).toThrow(/readonly/i);
			} finally {
				reader.close();
			}
		} finally {
			owner.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
