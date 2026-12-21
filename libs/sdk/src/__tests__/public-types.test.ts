import { expect, test } from "bun:test";
import { join } from "node:path";
import ts from "typescript";

const dir = join(import.meta.dir, "..");

test("the package entry exports every public response type", () => {
	const program = ts.createProgram([join(dir, "index.ts")], {
		module: ts.ModuleKind.ESNext,
		target: ts.ScriptTarget.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		noEmit: true,
	});
	const checker = program.getTypeChecker();
	const names = (file: string): readonly string[] => {
		const source = program.getSourceFile(join(dir, file));
		const symbol = source ? checker.getSymbolAtLocation(source) : undefined;
		return symbol ? checker.getExportsOfModule(symbol).map((item) => item.getName()) : [];
	};
	const entry = new Set(names("index.ts"));
	const declared = [...names("types.ts"), ...names("types-p2.ts")];
	expect(declared).toContain("HookRecallResponse");
	expect(declared.filter((name) => !entry.has(name))).toEqual([]);
});
