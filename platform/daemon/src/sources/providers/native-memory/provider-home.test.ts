import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { claudeCodeNativeMemorySource, codexNativeMemorySource, hermesNativeMemorySource } from "./provider";

const saved = { ...process.env };

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
});

test("native memory indexing reads each harness home from its connector", () => {
	process.env.CODEX_HOME = join("/fixture", "codex");
	process.env.CLAUDE_CONFIG_DIR = join("/fixture", "claude");
	process.env.HERMES_HOME = join("/fixture", "hermes");
	expect(codexNativeMemorySource().root).toBe(join("/fixture", "codex"));
	expect(claudeCodeNativeMemorySource().root).toBe(join("/fixture", "claude"));
	expect(hermesNativeMemorySource().root).toBe(join("/fixture", "hermes", "memories"));
});
