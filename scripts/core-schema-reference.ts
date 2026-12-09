import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	assertCatalog,
	columns,
	contentTables,
	identifier,
	snapshot,
	VOLATILE,
	type CatalogDb,
} from "../platform/core/binding/test/schema-catalog";
import { FIXED_TIME, FIXTURE_VERSIONS, legacyStart, seed } from "../platform/core/binding/test/reference-fixtures";
import {
	applyReferenceStep,
	migrateReference,
	openReference,
} from "../platform/core/binding/test/typescript-reference-adapter";

import { WORKLOAD } from "../platform/core/binding/test/reference-workload";

function literal(value: unknown): string {
	if (value === null) return "NULL";
	if (typeof value === "number" || typeof value === "bigint") return String(value);
	if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
	if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
	throw new Error("Unsupported dump value");
}

function freezeClocks(db: CatalogDb): void {
	for (const [table, names] of Object.entries(VOLATILE)) {
		for (const name of names) {
			if (!columns(db, table).includes(name) || name === "id") continue;
			db.prepare(`UPDATE ${identifier(table)} SET ${identifier(name)}=? WHERE ${identifier(name)} IS NOT NULL`).run(
				name === "duration_ms" ? 0 : FIXED_TIME,
			);
		}
	}
}

function dump(db: CatalogDb): string {
	const objects = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
	const tables = contentTables(db);
	const virtual = new Set(
		objects
			.filter((row) => typeof row.sql === "string" && /CREATE VIRTUAL TABLE/i.test(row.sql))
			.map((row) => row.name),
	);
	const vector = objects
		.filter((row) => typeof row.sql === "string" && /USING\s+vec0/i.test(row.sql))
		.map((row) => row.name);
	const lines = ["PRAGMA foreign_keys=OFF;", "BEGIN;"];
	for (const row of objects) {
		if (row.type === "table" && tables.includes(String(row.name)) && typeof row.sql === "string")
			lines.push(`${row.sql};`);
	}
	for (const row of objects) {
		if (row.type !== "table" || typeof row.name !== "string" || row.name === "sqlite_sequence") continue;
		if (!tables.includes(row.name)) continue;
		const names = columns(db, row.name);
		const withoutRowid = typeof row.sql === "string" && /WITHOUT ROWID/i.test(row.sql);
		const selected = withoutRowid || names.includes("rowid") ? names : ["rowid", ...names];
		const indexed =
			virtual.has(row.name) && !vector.includes(row.name)
				? ` WHERE rowid IN (SELECT id FROM ${identifier(`${row.name}_docsize`)})`
				: "";
		const rows = db
			.prepare(
				`SELECT ${selected.map((name) => `${identifier(name)} AS ${identifier(name)}`).join(",")} FROM ${identifier(row.name)}${indexed} ORDER BY ${selected.map(identifier).join(",")}`,
			)
			.all();
		for (const data of rows) {
			const values = selected.map((name) => {
				if (
					(row.name === "vector_shard_repairs" || row.name === "fts_shard_repairs") &&
					name === "source_root" &&
					typeof data[name] === "number"
				) {
					const referenced = db
						.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND rootpage=?")
						.get(data[name])?.name;
					if (typeof referenced === "string")
						return `(SELECT rootpage FROM sqlite_schema WHERE name=${literal(referenced)})`;
				}
				return literal(data[name]);
			});
			lines.push(
				`INSERT INTO ${identifier(row.name)} (${selected.map(identifier).join(",")}) VALUES (${values.join(",")});`,
			);
		}
	}
	if (objects.some((row) => row.name === "sqlite_sequence")) {
		lines.push("DELETE FROM sqlite_sequence;");
		for (const row of db.prepare("SELECT name,seq FROM sqlite_sequence ORDER BY name").all())
			lines.push(`INSERT INTO sqlite_sequence VALUES (${literal(row.name)},${literal(row.seq)});`);
	}
	for (const row of objects) {
		if (row.type !== "table" && typeof row.sql === "string") lines.push(`${row.sql};`);
	}
	lines.push(
		`PRAGMA user_version=${db.prepare("PRAGMA user_version").get()?.user_version};`,
		"COMMIT;",
		"PRAGMA foreign_keys=OFF;",
		"",
	);
	return lines.join("\n");
}

const sourceCommit = "694980ed22afb43e8fe3c8c7d124af404ef01838";
execFileSync("git", ["diff", "--exit-code", sourceCommit, "--", "platform/core/src"], { stdio: "pipe" });
const output = resolve(process.argv[2] ?? "platform/core/schema/reference");
const scratch = mkdtempSync(join(tmpdir(), "schema-reference-"));
mkdirSync(join(output, "fixtures"), { recursive: true });
const writeJson = (name: string, value: unknown): void => {
	const formatted = execFileSync(resolve("node_modules/.bin/biome"), ["format", "--stdin-file-path=catalog.json"], {
		input: `${JSON.stringify(value, null, "	")}\n`,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	writeFileSync(join(output, name), formatted);
};
const seeded: Record<string, Readonly<Record<string, number>>> = {};
try {
	writeJson("provenance.json", {
		sourceCommit,
		sourceTree: execFileSync("git", ["rev-parse", `${sourceCommit}:platform/core/src`], { encoding: "utf8" }).trim(),
		latestVersion: 196,
		generator: "scripts/core-schema-reference.ts",
	});
	const fresh = openReference(join(scratch, "fresh.db"));
	try {
		migrateReference(fresh);
		writeJson("fresh.json", snapshot(fresh));
	} finally {
		fresh.close();
	}
	for (const name of [
		"legacy-python",
		"legacy-cli-v1",
		...FIXTURE_VERSIONS.map((version) => `v${String(version).padStart(3, "0")}`),
	]) {
		console.log(`Generating ${name}`);
		const start = openReference(join(scratch, `${name}.db`));
		try {
			if (name === "legacy-python" || name === "legacy-cli-v1") {
				legacyStart(start, name);
				seeded[name] = { memories: 3 };
			} else {
				migrateReference(start, Number(name.slice(1)));
				seeded[name] = seed(start);
			}
			freezeClocks(start);
			writeFileSync(join(output, "fixtures", `${name}.sql`), dump(start));
			const replay = openReference(join(scratch, `${name}-replay.db`));
			try {
				replay.exec(readFileSync(join(output, "fixtures", `${name}.sql`), "utf8"));
				assertCatalog(snapshot(replay, true), snapshot(start, true), `${name} dump round trip`);
				migrateReference(replay);
				migrateReference(start);
				assertCatalog(snapshot(replay, true), snapshot(start, true), `${name} upgraded dump round trip`);
				writeJson(`fixtures/${name}.expected.json`, snapshot(replay, true));
			} finally {
				replay.close();
			}
		} finally {
			start.close();
		}
	}
	writeJson("seeded.json", seeded);
	const workload = openReference(join(scratch, "workload.db"));
	try {
		migrateReference(workload);
		for (const step of WORKLOAD) applyReferenceStep(workload, step);
		writeJson("workload-steps.json", WORKLOAD);
		writeJson("workload.json", snapshot(workload));
	} finally {
		workload.close();
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
