import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { assertCatalog, catalogSchema, snapshot, type Catalog } from "./schema-catalog";
import { loadDriver } from "./schema-parity-driver";
import { workloadStep } from "./reference-workload";

const root = resolve(import.meta.dir, "../../schema/reference");
const reference = resolve(process.env.SIGNET_SCHEMA_PARITY_REFERENCE ?? root);
const driver = await loadDriver();
const scratch = mkdtempSync(join(tmpdir(), "schema-parity-"));
const names = [
	"legacy-python",
	"legacy-cli-v1",
	"v001",
	"v030",
	"v060",
	"v095",
	"v120",
	"v150",
	"v176",
	"v186",
	"v195",
] as const;
const readCatalog = (name: string): Catalog =>
	catalogSchema.parse(JSON.parse(readFileSync(join(reference, name), "utf8")));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe(`frozen schema parity: ${driver.name}`, () => {
	test("fresh migration matches the frozen TypeScript schema", () => {
		const path = join(scratch, "fresh.db");
		driver.migrate(path);
		const db = driver.openRaw(path);
		try {
			const expected = readCatalog("fresh.json");
			assertCatalog(snapshot(db, false, expected.volatile), expected, "fresh");
		} finally {
			db.close();
		}
	});

	for (const name of names) {
		test(`${name} preserves schema and seeded data across upgrade and repeat migration`, () => {
			const path = join(scratch, `${name}.db`);
			const start = driver.openRaw(path);
			try {
				start.exec(readFileSync(join(reference, "fixtures", `${name}.sql`), "utf8"));
			} finally {
				start.close();
			}
			const expected = readCatalog(`fixtures/${name}.expected.json`);
			for (let pass = 0; pass < 2; pass++) {
				driver.migrate(path);
				const db = driver.openRaw(path);
				try {
					assertCatalog(snapshot(db, true, expected.volatile), expected, `${name} pass ${pass + 1}`);
				} finally {
					db.close();
				}
			}
		});
	}

	test("fixed runtime workload matches every compartment and admission shard", () => {
		const path = join(scratch, "workload.db");
		driver.migrate(path);
		const steps = z.array(workloadStep).parse(JSON.parse(readFileSync(join(reference, "workload-steps.json"), "utf8")));
		driver.workload(path, steps);
		const db = driver.openRaw(path);
		try {
			const expected = readCatalog("workload.json");
			assertCatalog(snapshot(db, false, expected.volatile), expected, "workload");
		} finally {
			db.close();
		}
	});

	test("normalization retains scalar types, virtual content and ordinary prefix tables", () => {
		const db = driver.openRaw(join(scratch, "normalization.db"));
		try {
			db.exec(
				"PRAGMA user_version=7; CREATE TABLE sample(i INTEGER,r REAL,t TEXT,b BLOB,n TEXT,clock TEXT); INSERT INTO sample VALUES(9007199254740993,1.0000000000000002,'quote '' café',X'00ff',NULL,'clock'); CREATE VIRTUAL TABLE words USING fts5(text); INSERT INTO words VALUES('evidence'); CREATE TABLE words_state(id INTEGER); INSERT INTO words_state VALUES(1)",
			);
			const result = snapshot(db, true, { sample: ["clock"] });
			expect(result.userVersion).toBe(7);
			expect(result.data?.sample?.rows).toEqual([
				[
					{ type: "integer", value: "9007199254740993" },
					{ type: "real", value: "3ff0000000000001" },
					{ type: "text", value: "quote ' café" },
					{ type: "blob", value: "00ff" },
					{ type: "null", value: null },
					{ type: "text", value: "<volatile>" },
				],
			]);
			expect(result.data?.words?.rows).toEqual([[{ type: "text", value: "evidence" }]]);
			expect(result.data?.words_state?.rows).toEqual([[{ type: "integer", value: "1" }]]);
			expect(result.data).not.toHaveProperty("words_data");
			expect(result.schema.find((object) => object.name === "words_data")).toBeDefined();
			const table = result.schema.find((object) => object.name === "sample");
			expect(table?.sql).toBe("CREATE TABLE sample(i INTEGER,r REAL,t TEXT,b BLOB,n TEXT,clock TEXT)");
			expect(table).not.toHaveProperty("rootpage");
			db.exec("UPDATE sample SET i=i-1");
			expect(() => assertCatalog(snapshot(db, true, { sample: ["clock"] }), result, "typed mutation")).toThrow(
				"typed mutation: data sample",
			);
			db.exec("UPDATE sample SET i=9007199254740993,clock=NULL");
			expect(() => assertCatalog(snapshot(db, true, { sample: ["clock"] }), result, "volatile null mutation")).toThrow(
				"volatile null mutation: data sample",
			);
			db.exec("UPDATE sample SET clock='another clock',r=1.0");
			expect(() => assertCatalog(snapshot(db, true, { sample: ["clock"] }), result, "real mutation")).toThrow(
				"real mutation: data sample",
			);
			db.exec(
				"CREATE TABLE fts_shard_repairs(source_root INTEGER); INSERT INTO fts_shard_repairs SELECT rootpage FROM sqlite_schema WHERE name='sample'",
			);
			const rootIdentity = snapshot(db, true);
			expect(rootIdentity.data?.fts_shard_repairs?.rows).toEqual([[{ type: "integer", value: "<rootpage:sample>" }]]);
			db.exec("UPDATE fts_shard_repairs SET source_root=(SELECT rootpage FROM sqlite_schema WHERE name='words_state')");
			expect(() => assertCatalog(snapshot(db, true), rootIdentity, "root identity mutation")).toThrow(
				"root identity mutation: data fts_shard_repairs",
			);
		} finally {
			db.close();
		}
	});
});
