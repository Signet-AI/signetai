import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHooksConfig } from "../http/hooks/config";
import { loadMemoryConfig, readRuntimeConfig } from "./memory-config";
import { openRuntimeConfig, reloadRuntimeConfig, runtimeConfigHealth } from "./runtime-config-store";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(config: string): string {
	const dir = mkdtempSync(join(tmpdir(), "signet-runtime-config-store-"));
	dirs.push(dir);
	writeFileSync(join(dir, "agent.yaml"), config);
	return dir;
}

describe("RuntimeConfigStore (#2366)", () => {
	it("keeps the last valid snapshot for request-time reads after a rejected edit", () => {
		const dir = workspace("memory:\n  pipelineV2:\n    graph:\n      enabled: false\n");
		openRuntimeConfig(dir);
		writeFileSync(join(dir, "agent.yaml"), "memory:\n  pipelineV2:\n    reranker:\n      device: gpu\n");

		const health = reloadRuntimeConfig(dir);

		expect(health?.valid).toBe(false);
		expect(health?.error).toContain("reranker.device");
		expect(runtimeConfigHealth()?.valid).toBe(false);
		expect(loadMemoryConfig(dir).pipelineV2.graph.enabled).toBe(false);
		expect(() => loadHooksConfig(dir)).not.toThrow();
	});

	it("swaps the snapshot on a valid edit and clears the degraded state", () => {
		const dir = workspace("memory:\n  pipelineV2:\n    graph:\n      enabled: false\n");
		openRuntimeConfig(dir);
		writeFileSync(
			join(dir, "agent.yaml"),
			"harnesses:\n  - codex\nmemory:\n  pipelineV2:\n    graph:\n      enabled: true\n",
		);

		expect(loadMemoryConfig(dir).pipelineV2.graph.enabled).toBe(false);
		expect(reloadRuntimeConfig(dir)).toEqual({ valid: true, error: null });
		expect(loadMemoryConfig(dir).pipelineV2.graph.enabled).toBe(true);
		expect(readRuntimeConfig(dir).yaml.harnesses).toEqual(["codex"]);
	});

	it("does not serve another workspace from the snapshot", () => {
		openRuntimeConfig(workspace("memory:\n  pipelineV2:\n    graph:\n      enabled: false\n"));
		const other = workspace("memory:\n  pipelineV2:\n    graph:\n      enabled: true\n");
		expect(reloadRuntimeConfig(other)).toBeNull();
		expect(loadMemoryConfig(other).pipelineV2.graph.enabled).toBe(true);
	});
});
