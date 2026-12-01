import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

const routesRoot = import.meta.dir;
const methods = new Set(["post", "put", "patch"]);
const memoryWrites =
	/\btxIngestEnvelope\b|\benqueueDocumentIngestJob\b|\bimportDocument\b|INSERT INTO (?:memories|documents)\b/;

const owners: Readonly<Record<string, string>> = {
	"POST /api/memory/remember": "resolveWriteProject",
	"POST /api/memory/save": "resolveWriteProject",
	"POST /api/hook/remember": "resolveWriteProject",
	"POST /api/documents": "resolveWriteProject",
};

const exempt: Readonly<Record<string, string>> = {
	"POST /api/sources/import": "the import owner refuses project-bound actors with project_not_permitted",
};

interface Registration {
	readonly signature: string;
	readonly text: string;
}

function functionBodies(source: ts.SourceFile): Map<string, string> {
	const bodies = new Map<string, string>();
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name && node.body) bodies.set(node.name.text, node.body.getText(source));
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			(ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
		)
			bodies.set(node.name.text, node.initializer.getText(source));
		ts.forEachChild(node, visit);
	};
	visit(source);
	return bodies;
}

function referenced(node: ts.Node): Set<string> {
	const names = new Set<string>();
	const visit = (child: ts.Node): void => {
		if (ts.isIdentifier(child)) names.add(child.text);
		ts.forEachChild(child, visit);
	};
	visit(node);
	return names;
}

async function writeRoutes(): Promise<readonly Registration[]> {
	const routes: Registration[] = [];
	for await (const file of new Glob("*.ts").scan({ cwd: routesRoot })) {
		if (file.includes(".test.")) continue;
		const source = ts.createSourceFile(
			file,
			await readFile(join(routesRoot, file), "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		const bodies = functionBodies(source);
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
				const path = node.arguments[0];
				if (
					methods.has(node.expression.name.text) &&
					path &&
					ts.isStringLiteralLike(path) &&
					path.text.startsWith("/api/")
				) {
					const helpers = [...referenced(node)].flatMap((name) => {
						const body = bodies.get(name);
						return body === undefined ? [] : [body];
					});
					routes.push({
						signature: `${node.expression.name.text.toUpperCase()} ${path.text}`,
						text: [node.getText(source), ...helpers].join("\n"),
					});
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	return routes;
}

describe("memory-creating write route inventory", () => {
	it("resolves the destination project of every principal memory write through the write-project owner", async () => {
		const routes = await writeRoutes();
		const writers = routes.filter((route) => memoryWrites.test(route.text)).map((route) => route.signature);
		expect([...new Set(writers)].sort()).toEqual([...Object.keys(owners), ...Object.keys(exempt)].sort());
		const unowned = routes
			.filter((route) => route.signature in owners)
			.filter((route) => !new RegExp(`\\b${owners[route.signature]}\\(`).test(route.text))
			.map((route) => route.signature);
		expect(unowned).toEqual([]);
	});

	it("routes every hook write through the session validator that applies the write-project rule", async () => {
		const routes = await writeRoutes();
		const hooks = routes.filter((route) => route.signature.startsWith("POST /api/hooks/"));
		expect(hooks.length).toBeGreaterThan(8);
		const unvalidated = hooks
			.filter((route) => !/\bvalidateSessionControl\(/.test(route.text))
			.map((route) => route.signature);
		expect(unvalidated).toEqual(["POST /api/hooks/synthesis/complete"]);
		expect(hooks.find((route) => route.signature === "POST /api/hooks/synthesis/complete")?.text).toContain(
			"SYNTHESIS_COMPLETION_RETIRED",
		);
	});
});
