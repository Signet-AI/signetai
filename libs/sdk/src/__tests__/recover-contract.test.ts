import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";

test("recoverMemory does not type-check without the reason the daemon requires", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-sdk-types-"));
	const fixture = join(root, "recover.ts");
	writeFileSync(
		fixture,
		[
			`import type { SignetClient } from ${JSON.stringify(join(import.meta.dir, "..", "index"))};`,
			"declare const client: SignetClient;",
			'client.recoverMemory("id", { reason: "restore" });',
			'client.recoverMemory("id");',
			'client.recoverMemory("id", {});',
		].join("\n"),
	);
	try {
		const program = ts.createProgram([fixture], {
			strict: true,
			noEmit: true,
			skipLibCheck: true,
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			resolveJsonModule: true,
			types: [],
			lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
		});
		const source = program.getSourceFile(fixture);
		const rejected = program
			.getSemanticDiagnostics(source)
			.map((diagnostic) => source?.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line);

		expect(rejected).toEqual([3, 4]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
