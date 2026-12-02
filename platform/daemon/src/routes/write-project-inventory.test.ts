import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

const routesRoot = import.meta.dir;
const sourceRoot = join(import.meta.dir, "..");
const methods = new Set(["post", "put", "patch"]);
const memoryInsert = /INSERT(?:\s+OR\s+\w+)?\s+INTO\s+"?memories"?(?=[\s(])/;

const rawMemoryInserts: Readonly<Record<string, string>> = {
	"transactions.ts": "txIngestEnvelope, which takes a WriteProject",
	"session-transcripts.ts":
		"commitCompactionSummaryInTx, reached only through commitCompactionSummary, which takes a WriteProject",
};

const principalProjects: Readonly<Record<string, string>> = {
	"routes/utils.ts": "resolveWriteProject",
};

const sourceProjects: Readonly<Record<string, string>> = {
	"pipeline/document-worker.ts": "document chunks keep the project the document row was written with",
	"ontology-proposals.ts": "Dreaming attribute projections are agent-level ontology rows",
	"reflection-owner.ts": "a reflection answer stays with its agent-level reflection",
};

async function productionSources(): Promise<ReadonlyMap<string, string>> {
	const sources = new Map<string, string>();
	for await (const file of new Glob("**/*.ts").scan({ cwd: sourceRoot })) {
		if (/(?:\.test\.|\.bench\.|(?:^|\/)test-support\/|(?:^|\/)__tests__\/)/.test(file)) continue;
		sources.set(file, await readFile(join(sourceRoot, file), "utf8"));
	}
	return sources;
}

function filesMatching(sources: ReadonlyMap<string, string>, pattern: RegExp): string[] {
	return [...sources].flatMap(([file, text]) => (pattern.test(text) ? [file] : [])).sort();
}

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
	it("creates memory rows only through owners that require a resolved write project", async () => {
		const sources = await productionSources();
		expect(sources.size).toBeGreaterThan(200);
		expect(filesMatching(sources, memoryInsert)).toEqual(Object.keys(rawMemoryInserts).sort());
		expect(filesMatching(sources, /\bcommitCompactionSummaryInTx\b/)).toEqual(
			["db-owner-runtime.ts", "db-owner-worker.ts", "session-transcripts.ts"].sort(),
		);
		expect(filesMatching(sources, /\bnew WriteProject\b/)).toEqual(["write-project.ts"]);
		expect(filesMatching(sources, /\bfromPrincipal\b/)).toEqual(
			[...Object.keys(principalProjects), "write-project.ts"].sort(),
		);
		expect(filesMatching(sources, /\bfromSource\b/)).toEqual(
			[...Object.keys(sourceProjects), "write-project.ts"].sort(),
		);
		const utils = sources.get("routes/utils.ts") ?? "";
		expect(utils.match(/\bfromPrincipal\b/g)?.length).toBe(1);
		const writeProjectOwner = utils.slice(utils.indexOf("export function resolveWriteProject("));
		expect(writeProjectOwner.slice(0, writeProjectOwner.indexOf("\n}\n"))).toContain("WriteProject.fromPrincipal(");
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
