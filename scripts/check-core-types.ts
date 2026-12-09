import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { command, finish, root } from "./core-guardrails.ts";

const readOperations = new Set(["queue.next_runnable"]);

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
			const operation = op !== undefined && ts.isLiteralTypeNode(op) && ts.isStringLiteral(op.literal) ? op.literal.text : declaration.name.text;
			if (readOperations.has(operation)) continue;
			const id = fields.find((field) => field.name.getText(parsed).replaceAll('"', "") === "requestId");
			if (id === undefined || id.questionToken !== undefined || id.type?.kind !== ts.SyntaxKind.StringKeyword) violations.push(`${operation}: mutating request requires requestId: string`);
		}
	}
	return violations;
}

export function checkGeneratedFiles(actual: string, expected: string, name: string): readonly string[] {
	return actual === expected ? [] : [`Generated core type drift: ${name}`];
}

if (import.meta.main) {
	const scratch = mkdtempSync(join(tmpdir(), "signet-core-types-"));
	try {
		command(["cargo", "run", "--locked", "-p", "signet-core-types", "--example", "generate", "--", scratch], join(root, "platform/core"));
		const directory = join(root, "platform/core/binding/generated");
		const violations: string[] = [];
		for (const name of ["index.ts", "openapi-components.json"]) {
			const generated = readFileSync(join(scratch, name), "utf8");
			if (name === "index.ts") violations.push(...auditRequestIds(generated));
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
