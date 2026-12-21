import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	loadConfiguredHarnesses,
	preflightWorkspace,
	readPipelinePauseState,
	resolveWorkspaceLayout,
} from "@signet/core";
import { loadGitConfig } from "../http/routes/git-config";
import { isInferenceRouterConfigPath } from "../inference/router/router";
import { loadMemoryConfig, readRuntimeConfig } from "./memory-config";
import { readRuntimeConfigFile } from "./runtime-file";

const CONFIG = "harnesses:\n  - codex\nmemory:\n  pipelineV2:\n    paused: true\n";

const readers: readonly (readonly [string, (dir: string) => unknown])[] = [
	["readRuntimeConfig", (dir) => readRuntimeConfig(dir).yaml.harnesses],
	["loadMemoryConfig", (dir) => loadMemoryConfig(dir).pipelineV2.paused],
	["readRuntimeConfigFile", (dir) => readRuntimeConfigFile(dir).then((file) => file.text)],
	["readPipelinePauseState", (dir) => readPipelinePauseState(dir).paused],
	["loadConfiguredHarnesses", (dir) => loadConfiguredHarnesses(dir)],
	["loadGitConfig", (dir) => loadGitConfig(dir).enabled],
	[
		"preflightWorkspace",
		(dir) => {
			const preflight = preflightWorkspace({ env: { SIGNET_PATH: dir }, home: dir });
			if (preflight.status !== "ready") throw new Error(preflight.reasons.join("; "));
			return preflight.status;
		},
	],
];

let dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

function workspace(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), "signet-agent-config-file-"));
	dirs.push(dir);
	const database = resolveWorkspaceLayout(dir).database;
	mkdirSync(join(database, ".."), { recursive: true });
	writeFileSync(database, "");
	writeFileSync(join(dir, name), CONFIG);
	return dir;
}

describe("agent.yaml is the only workspace config file (#2363)", () => {
	for (const [reader, read] of readers) {
		it(`${reader} reads agent.yaml`, async () => {
			expect(await read(workspace("agent.yaml"))).toBeDefined();
		});

		for (const retired of ["AGENT.yaml", "config.yaml"]) {
			it(`${reader} refuses ${retired} with a rename instruction`, async () => {
				const dir = workspace(retired);
				await expect(Promise.resolve().then(() => read(dir))).rejects.toThrow(/rename it to .*agent\.yaml/);
			});
		}
	}

	it("the inference router watches only agent.yaml", () => {
		expect(isInferenceRouterConfigPath("/ws", "/ws/agent.yaml")).toBe(true);
		expect(isInferenceRouterConfigPath("/ws", "/ws/AGENT.yaml")).toBe(false);
	});
});
