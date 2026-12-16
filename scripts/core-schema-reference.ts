import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { catalogSchema, type Catalog } from "../platform/core/binding/test/schema-catalog.ts";
import { readReferenceCatalog } from "../platform/core/binding/test/reference-catalog.ts";

const input = resolve(process.argv[2] ?? "platform/core/schema/reference");
const output = resolve(process.argv[3] ?? input);
const names = [
	"fresh.json",
	"workload.json",
	...readdirSync(join(input, "fixtures"))
		.filter((name) => name.endsWith(".expected.json"))
		.sort()
		.map((name) => `fixtures/${name}`),
];
const catalogs = names.map((name) => {
	const value: unknown = JSON.parse(readFileSync(join(input, name), "utf8"));
	const full = catalogSchema.safeParse(value);
	return { name, catalog: full.success ? full.data : readReferenceCatalog(input, name) };
});
const schemas: Record<string, readonly string[]> = {};
const objects: Record<string, Catalog["schema"][number]> = {};
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const writeJson = (name: string, value: unknown): void => {
	const formatted = execFileSync(resolve("node_modules/.bin/biome"), ["format", "--stdin-file-path=catalog.json"], {
		input: `${JSON.stringify(value, null, "\t")}\n`,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	mkdirSync(dirname(join(output, name)), { recursive: true });
	writeFileSync(join(output, name), formatted);
};
for (const { name, catalog } of catalogs) {
	const key = digest(catalog.schema);
	schemas[key] = catalog.schema.map((object) => {
		const objectKey = digest(object);
		objects[objectKey] = object;
		return objectKey;
	});
	writeJson(name, { ...catalog, schema: key });
}
writeJson("schemas.json", { objects, schemas });
if (output !== input) {
	const unchanged = [
		...readdirSync(input, { withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name),
		...readdirSync(join(input, "fixtures")).map((name) => `fixtures/${name}`),
	].filter((name) => name !== "schemas.json" && !names.includes(name));
	for (const name of unchanged) writeFileSync(join(output, name), readFileSync(join(input, name)));
}
for (const { name, catalog } of catalogs) {
	if (JSON.stringify(readReferenceCatalog(output, name)) !== JSON.stringify(catalog))
		throw new Error(`Lossy reference compaction: ${name}`);
}
console.log(`Compacted ${catalogs.length} frozen catalogs into ${Object.keys(schemas).length} shared schemas`);
