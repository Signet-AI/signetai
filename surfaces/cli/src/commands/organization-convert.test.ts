import { expect, test } from "bun:test";
import { harnessRegistryKey, parseHarnessBindings } from "./organization-convert.js";

test("a harness bound to one agent keeps the registry key its runtime reads", () => {
	const bindings = parseHarnessBindings(["claude-code=research", "codex"]);
	expect(bindings.map((binding) => harnessRegistryKey(binding, bindings, binding.harness))).toEqual([
		"claude-code",
		"codex",
	]);
});

test("a harness bound to several agents keeps the default key plain and suffixes the others", () => {
	const bindings = parseHarnessBindings(["openclaw", "openclaw=research", "openclaw=ops"]);
	expect(bindings.map((binding) => harnessRegistryKey(binding, bindings, binding.harness))).toEqual([
		"openclaw",
		"openclaw.research",
		"openclaw.ops",
	]);
});
