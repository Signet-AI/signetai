import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import { hookLifecycleMappings } from "../../surfaces/cli/src/lib/hook-lifecycle.js";

const root = resolve(import.meta.dir, "../..");
const knownEvents = new Set(Object.values(hookLifecycleMappings).flatMap((mapping) => Object.keys(mapping.events)));

function eventNames(bundle: string): ReadonlySet<string> {
	const events = new Set<string>();
	const source = ts.createSourceFile("bundle.js", bundle, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const visit = (node: ts.Node): void => {
		if (ts.isStringLiteralLike(node) && knownEvents.has(node.text)) events.add(node.text);
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			/^(EXTENSION|PLUGIN)_BUNDLE$/.test(node.name.text) &&
			node.initializer &&
			ts.isStringLiteralLike(node.initializer)
		) {
			for (const event of eventNames(node.initializer.text)) events.add(event);
		}
		if (
			ts.isPropertyAssignment(node) &&
			(ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
			node.name.text === "events" &&
			ts.isObjectLiteralExpression(node.initializer)
		) {
			for (const property of node.initializer.properties) {
				if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
					if (knownEvents.has(property.name.text)) events.add(property.name.text);
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return events;
}

function foreignEvents(harness: string, bundle: string): readonly string[] {
	const mapping = hookLifecycleMappings[harness];
	if (!mapping) throw new Error(`No lifecycle declaration for ${harness}`);
	return [...eventNames(bundle)].filter((event) => !Object.hasOwn(mapping.events, event)).sort();
}

for await (const manifest of new Bun.Glob("integrations/*/*/package.json").scan({ cwd: root })) {
	const pkg = await Bun.file(resolve(root, manifest)).json();
	if (typeof pkg.scripts?.build !== "string") continue;
	const harness = manifest.split("/")[1];
	if (!harness || typeof pkg.main !== "string") throw new Error(`Missing bundle owner or entry: ${manifest}`);
	const artifact = resolve(root, dirname(manifest), pkg.main);
	test(`${manifest} ships no foreign hook event literals or mappings`, async () => {
		const bundle = await readFile(artifact, "utf8");
		expect(bundle.length).toBeGreaterThan(0);
		expect(foreignEvents(harness, bundle)).toEqual([]);
	});
}

test("bundle isolation rejects foreign mapping keys and runtime event literals", () => {
	for (const event of ["session_branch", "on_session_end", "session_end", "session.idle"]) {
		expect(foreignEvents("pi", `const map = { events: { ${JSON.stringify(event)}: "final" } };`)).toEqual([event]);
		expect(foreignEvents("pi", `host.on(${JSON.stringify(event)}, handler);`)).toEqual([event]);
	}
	expect(foreignEvents("pi", 'const map = { events: { session_branch: "final" } };')).toEqual(["session_branch"]);
	for (const name of ["EXTENSION_BUNDLE", "PLUGIN_BUNDLE"]) {
		const embedded = 'host.on("session_branch", handler);';
		expect(foreignEvents("pi", `const ${name} = ${JSON.stringify(embedded)};`)).toEqual(["session_branch"]);
	}
	expect(foreignEvents("pi", 'host.on("session_fork", handler);')).toEqual([]);
});
