import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { catalogSchema, type Catalog } from "./schema-catalog.ts";

const compactCatalog = catalogSchema.extend({ schema: z.string().regex(/^[0-9a-f]{64}$/) });
const key = z.string().regex(/^[0-9a-f]{64}$/);
const sharedSchemas = z.object({
	objects: z.record(key, catalogSchema.shape.schema.element),
	schemas: z.record(key, z.array(key)),
});

export function readReferenceCatalog(root: string, name: string): Catalog {
	const value = compactCatalog.parse(JSON.parse(readFileSync(join(root, name), "utf8")));
	const schemas = sharedSchemas.parse(JSON.parse(readFileSync(join(root, "schemas.json"), "utf8")));
	return catalogSchema.parse({
		...value,
		schema: schemas.schemas[value.schema]?.map((key) => schemas.objects[key]),
	});
}
