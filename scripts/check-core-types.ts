import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { command, finish, root } from "./core-guardrails.ts";

const readOperations = new Set([
	"DomainReadRequest",

	"queue.next_runnable",
	"OfflineInspectRequest",
	"OfflineVectorInspectRequest",
	"OfflineExportPageRequest",
	"OfflineExportOpenRequest",
	"OfflineExportCloseRequest",
	"OfflineImportOpenRequest",
	"OfflineImportAbortRequest",
	"IntegrityCheckRequest",
	"IntegrityCheckpointGetRequest",
	"StorageSnapshotRequest",
	"ScopeResolveWriteRequest",
	"ContentReadRequest",
	"GraphReadRequest",
	"ContentPublicResponseRequest",
	"ContentRedactPointersRequest",
	"ClassificationReadRequest",
	"IndexVectorRepairNeededRequest",
	"SearchKeywordRequest",
	"SearchVectorRequest",
	"SearchHybridRequest",
]);

export function auditRequestIds(source: string): readonly string[] {
	const parsed = ts.createSourceFile("generated.ts", source, ts.ScriptTarget.Latest, true);
	const violations: string[] = [];
	for (const declaration of parsed.statements) {
		if (!ts.isTypeAliasDeclaration(declaration) || !declaration.name.text.endsWith("Request")) continue;
		const variants = ts.isUnionTypeNode(declaration.type) ? declaration.type.types : [declaration.type];
		for (const variant of variants) {
			if (!ts.isTypeLiteralNode(variant)) {
				violations.push(`${declaration.name.text}: request must expose its fields`);
				continue;
			}
			const fields = variant.members.filter(ts.isPropertySignature);
			const op = fields.find((field) => field.name.getText(parsed).replaceAll('"', "") === "op")?.type;
			const operation =
				op !== undefined && ts.isLiteralTypeNode(op) && ts.isStringLiteral(op.literal)
					? op.literal.text
					: declaration.name.text;
			if (readOperations.has(operation)) continue;
			const id = fields.find((field) => field.name.getText(parsed).replaceAll('"', "") === "requestId");
			if (id === undefined || id.questionToken !== undefined || id.type?.kind !== ts.SyntaxKind.StringKeyword)
				violations.push(`${operation}: mutating request requires requestId: string`);
		}
	}
	return violations;
}

export function auditSchemaRequestIds(value: unknown): readonly string[] {
	const schemas = z.object({ schemas: z.record(z.string(), z.unknown()) }).parse(value).schemas;
	const object = z
		.object({
			properties: z
				.record(
					z.string(),
					z.union([
						z
							.object({ const: z.unknown().optional(), type: z.union([z.string(), z.array(z.string())]).optional() })
							.passthrough(),
						z.boolean(),
					]),
				)
				.optional(),
			required: z.array(z.string()).optional(),
		})
		.passthrough();
	return Object.entries(schemas)
		.filter(([name]) => name.endsWith("Request"))
		.flatMap(([name, schema]) => {
			const union = z
				.object({ oneOf: z.array(z.unknown()).optional() })
				.passthrough()
				.parse(schema);
			return (union.oneOf ?? [schema]).flatMap((variant) => {
				const parsed = object.parse(variant);
				const op = parsed.properties?.op;
				const operation = typeof op === "object" && typeof op.const === "string" ? op.const : name;
				if (readOperations.has(operation)) return [];
				const requestId = parsed.properties?.requestId;
				return typeof requestId === "object" && requestId.type === "string" && parsed.required?.includes("requestId")
					? []
					: [`${operation}: mutating schema requires requestId: string`];
			});
		});
}

export function checkGeneratedFiles(actual: string, expected: string, name: string): readonly string[] {
	return actual === expected ? [] : [`Generated core type drift: ${name}`];
}

if (import.meta.main) {
	const scratch = mkdtempSync(join(tmpdir(), "signet-core-types-"));
	try {
		command(
			["cargo", "run", "--locked", "-p", "signet-core-types", "--example", "generate", "--", scratch],
			join(root, "platform/core"),
		);
		const directory = join(root, "platform/core/binding/generated");
		const violations: string[] = [];
		for (const name of ["index.ts", "vocabulary.ts", "openapi-components.json"]) {
			const generated = readFileSync(join(scratch, name), "utf8");
			if (name.endsWith(".ts")) violations.push(...auditRequestIds(generated));
			else violations.push(...auditSchemaRequestIds(JSON.parse(generated)));
			if (process.argv.includes("--write")) {
				mkdirSync(directory, { recursive: true });
				writeFileSync(join(directory, name), generated);
			} else violations.push(...checkGeneratedFiles(readFileSync(join(directory, name), "utf8"), generated, name));
		}
		finish(violations);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
