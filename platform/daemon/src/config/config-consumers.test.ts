import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Glob } from "bun";
import { DEFAULT_HOOKS_CONFIG } from "../http/hooks/config";
import { DEFAULT_DREAMING, DEFAULT_PIPELINE_V2 } from "./memory-config";

const root = join(import.meta.dir, "..");

function productionSources(): ReadonlyMap<string, string> {
	const sources = new Map<string, string>();
	for (const path of new Glob("**/*.ts").scanSync(root)) {
		if (path.endsWith(".test.ts") || path.includes("__tests__") || path.endsWith(".bench.ts")) continue;
		const text = readFileSync(join(root, path), "utf8");
		if (path === "config/memory-config.ts") {
			sources.set(path, text.slice(text.indexOf("export function graphWriteCaps")));
			continue;
		}
		if (path === "http/hooks/config.ts") {
			sources.set(path, text.slice(text.indexOf("export function resolveHooksConfigForHarness")));
			continue;
		}
		sources.set(path, text);
	}
	return sources;
}

function leaves(value: unknown, path: readonly string[] = []): readonly (readonly string[])[] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return [path];
	return Object.entries(value).flatMap(([key, child]) =>
		key === "policies" || key === "queue" || key === "contextProfiles" || key === "harnessProfiles"
			? [[...path, key]]
			: leaves(child, [...path, key]),
	);
}

describe("every normalized config key has a runtime consumer (#2365, #2347, #2369)", () => {
	const sources = productionSources();
	const sections = [
		["memory.pipelineV2", DEFAULT_PIPELINE_V2],
		["memory.dreaming", DEFAULT_DREAMING],
		["hooks", DEFAULT_HOOKS_CONFIG],
	] as const;
	for (const [prefix, defaults] of sections) {
		for (const path of leaves(defaults)) {
			const leaf = path[path.length - 1] ?? "";
			it(`${prefix}.${path.join(".")} is read outside the parser`, () => {
				const readers = [...sources].filter(([, text]) => new RegExp(`\\.${leaf}\\b`).test(text));
				expect(readers.map(([path]) => relative(root, join(root, path)))).not.toEqual([]);
			});
		}
	}
});
