import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMemoryConfig } from "./memory-config";
import { livePauseState } from "./active-config";
import { openRuntimeConfig, reloadRuntimeConfig, runtimeConfigHealth } from "./runtime-config-store";
import {
	pruneAgentRosterProjection,
	publishRuntimeConfig,
	readAuthSetting,
	removedAgentRosterWarning,
	updateAuthSetting,
} from "./runtime-file";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(config?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "signet-runtime-file-"));
	dirs.push(dir);
	if (config !== undefined) writeFileSync(join(dir, "agent.yaml"), config);
	return dir;
}

const GRAPH_OFF = "memory:\n  pipelineV2:\n    graph:\n      enabled: false\n";
const GRAPH_ON = "memory:\n  pipelineV2:\n    graph:\n      enabled: true\n";
const BAD_ROUTING = `${GRAPH_ON}inference:\n  targets:\n    a:\n      executor: acpx\n      models:\n        default:\n          model: x\n`;

function graph(dir: string): boolean {
	return loadMemoryConfig(dir).pipelineV2.graph.enabled;
}

describe("publishing agent.yaml", () => {
	it("keeps the newer file when an earlier save finishes late", async () => {
		const dir = workspace(GRAPH_ON);
		const file = join(dir, "agent.yaml");
		openRuntimeConfig(dir);
		let finished = false;
		const saveA = publishRuntimeConfig(dir, GRAPH_OFF).then(() => {
			finished = true;
		});
		while (readFileSync(file, "utf8") !== GRAPH_OFF) await new Promise((resolve) => setImmediate(resolve));
		expect(finished).toBe(false);
		writeFileSync(file, GRAPH_ON);
		reloadRuntimeConfig(dir);
		await saveA;
		expect(graph(dir)).toBe(true);
	});

	it("keeps the last good config and its pause state while agent.yaml is missing", async () => {
		const file = "agent.yaml";
		const paused = `${GRAPH_OFF}    paused: true\n`;
		const dir = workspace(paused);
		openRuntimeConfig(dir);
		rmSync(join(dir, file));
		expect(reloadRuntimeConfig(dir)).toEqual({ valid: false, error: "agent.yaml is missing" });
		expect(runtimeConfigHealth()?.valid).toBe(false);
		expect(graph(dir)).toBe(false);
		expect(await livePauseState(dir, join(dir, file))).toBe(true);
		writeFileSync(join(dir, file), paused);
		expect(reloadRuntimeConfig(dir)).toEqual({ valid: true, error: null });
	});

	it.skipIf(process.getuid?.() === 0)("keeps the last good config while agent.yaml is unreadable", () => {
		const dir = workspace(GRAPH_OFF);
		openRuntimeConfig(dir);
		chmodSync(join(dir, "agent.yaml"), 0o000);
		expect(reloadRuntimeConfig(dir)?.valid).toBe(false);
		expect(graph(dir)).toBe(false);
	});

	it("starts with defaults when there is no agent.yaml and stays valid", () => {
		const dir = workspace();
		expect(openRuntimeConfig(dir).memory.pipelineV2.graph.enabled).toBe(true);
		expect(reloadRuntimeConfig(dir)).toEqual({ valid: true, error: null });
	});

	it("rejects a malformed routing section and keeps the last good config", () => {
		const dir = workspace(GRAPH_OFF);
		openRuntimeConfig(dir);
		for (const [content, detail] of [
			[BAD_ROUTING, "targets.a"],
			[`${GRAPH_ON}inference: nonsense\n`, "inference="],
			[`${GRAPH_ON}inference:\n  targets: [x]\n`, "targets="],
		]) {
			writeFileSync(join(dir, "agent.yaml"), content);
			const health = reloadRuntimeConfig(dir);
			expect(health?.valid, content).toBe(false);
			expect(health?.error).toContain(detail);
			expect(graph(dir)).toBe(false);
		}
	});

	it("starts on a malformed routing section but reports it", () => {
		const dir = workspace(BAD_ROUTING);
		openRuntimeConfig(dir);
		expect(runtimeConfigHealth()?.valid).toBe(false);
		expect(runtimeConfigHealth()?.error).toContain("targets.a");
	});
});

describe("POST /api/config", () => {
	interface Outcome {
		readonly saves: readonly { readonly status: number; readonly success?: boolean; readonly error?: string }[];
		readonly replies: readonly string[];
	}

	function save(dir: string, contents: readonly string[], prompt = false): Outcome {
		const module = (path: string) => JSON.stringify(join(import.meta.dir, path));
		const script = `
			import { Hono } from "hono";
			const { openRuntimeConfig } = await import(${module("runtime-config-store.ts")});
			const { registerMiscRoutes } = await import(${module("../http/routes/misc-routes.ts")});
			const { getOrCreateInferenceRouter } = await import(${module("../inference/router/router.ts")});
			const workspace = process.env.SIGNET_PATH;
			openRuntimeConfig(workspace);
			const app = new Hono();
			registerMiscRoutes(app);
			const router = getOrCreateInferenceRouter(workspace);
			const gateways = ["first", "second"].map((name) => Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: (request) => request.method === "GET" ? Response.json({ data: [] }) : new Response(
					[{ choices: [{ delta: { content: name } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]
						.map((chunk) => "data: " + JSON.stringify(chunk) + "\\n\\n").join("") + "data: [DONE]\\n\\n",
					{ headers: { "content-type": "text/event-stream" } },
				),
			}));
			const saves = [];
			const replies = [];
			for (const content of ${JSON.stringify(contents)}) {
				const response = await app.request("/api/config", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						file: "agent.yaml",
						content: content.replace("$FIRST", gateways[0].url.origin).replace("$SECOND", gateways[1].url.origin),
					}),
				});
				saves.push({ status: response.status, ...(await response.json()) });
				if (!${prompt}) continue;
				const result = await router.execute({ operation: "interactive" }, "hello", { timeoutMs: 5000 });
				replies.push(result.ok ? result.value.text : result.error.message);
			}
			console.log(JSON.stringify({ saves, replies }));
			process.exit(0);
		`;
		const output = execFileSync(process.execPath, ["--eval", script], {
			encoding: "utf8",
			env: { ...process.env, SIGNET_PATH: dir },
			timeout: 20_000,
		});
		return JSON.parse(output.trim().split("\n").at(-1) ?? "");
	}

	for (const [problem, content, detail] of [
		["a setting outside the pipeline section", "search:\n  min_score: 2\n", "search.min_score is invalid"],
		["a malformed routing section", BAD_ROUTING, "targets.a"],
		["an inference section that is not a mapping", "inference: nonsense\n", "inference="],
		["inference targets that are not a mapping", "inference:\n  targets: [x]\n", "targets="],
		["invalid YAML", "agent: [\n", "invalid YAML"],
	] as const) {
		it(`rejects ${problem} and leaves the file untouched`, () => {
			const dir = workspace(GRAPH_OFF);
			const { saves } = save(dir, [content]);
			expect(saves[0]).toMatchObject({ status: 400, error: expect.stringContaining(detail) });
			expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toBe(GRAPH_OFF);
		});
	}

	it("routes the next inference request through a target changed by the save", () => {
		const routing = (origin: string) =>
			`inference:\n  targets:\n    box:\n      executor: openai-compatible\n      endpoint: ${origin}/v1\n      models:\n        default:\n          model: m\n  workloads:\n    interactive:\n      target: box/default\n`;
		const outcome = save(workspace(GRAPH_OFF), [routing("$FIRST"), routing("$SECOND")], true);
		expect(outcome).toEqual({
			saves: [
				{ status: 200, success: true },
				{ status: 200, success: true },
			],
			replies: ["first", "second"],
		});
	});

	it("checks the pause state under the lock that pause and resume hold", () => {
		const dir = workspace(GRAPH_OFF);
		const module = (path: string) => JSON.stringify(join(import.meta.dir, path));
		const paused = `${GRAPH_OFF}    paused: true\n`;
		const script = `
			import { Hono } from "hono";
			import { writeFileSync } from "node:fs";
			import { join } from "node:path";
			const { withFileLock } = await import("@signet/core/private-state");
			const { openRuntimeConfig, reloadRuntimeConfig } = await import(${module("runtime-config-store.ts")});
			const { registerMiscRoutes } = await import(${module("../http/routes/misc-routes.ts")});
			const workspace = process.env.SIGNET_PATH;
			openRuntimeConfig(workspace);
			const app = new Hono();
			registerMiscRoutes(app);
			let save;
			await withFileLock(join(workspace, ".pipeline-config.lock"), async () => {
				save = app.request("/api/config", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ file: "agent.yaml", content: ${JSON.stringify(GRAPH_ON)} }),
				});
				await Bun.sleep(500);
				writeFileSync(join(workspace, "agent.yaml"), ${JSON.stringify(paused)});
				reloadRuntimeConfig(workspace);
			});
			console.log((await save).status);
			process.exit(0);
		`;
		const output = execFileSync(process.execPath, ["--eval", script], {
			cwd: import.meta.dir,
			encoding: "utf8",
			env: { ...process.env, SIGNET_PATH: dir },
			timeout: 20_000,
		});
		expect(output.trim().split("\n").at(-1)).toBe("409");
		expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toBe(paused);
	}, 30_000);

	it.skipIf(process.platform === "win32")("keeps the file mode and follows a linked agent.yaml", () => {
		const target = join(workspace(GRAPH_OFF), "agent.yaml");
		chmodSync(target, 0o640);
		const dir = workspace();
		symlinkSync(target, join(dir, "agent.yaml"));
		expect(save(dir, [GRAPH_ON]).saves[0]).toMatchObject({ status: 200 });
		expect(lstatSync(join(dir, "agent.yaml")).isSymbolicLink()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe(GRAPH_ON);
		expect(statSync(target).mode & 0o777).toBe(0o640);
	});

	it.skipIf(process.platform === "win32")("edits agent.yaml through a linked workspace directory", async () => {
		const dir = workspace(`${GRAPH_OFF}agents:\n  roster:\n    - name: gone\n    - name: kept\n`);
		const alias = join(workspace(), "alias");
		symlinkSync(dir, alias);
		await pruneAgentRosterProjection(alias, ["gone"]);
		expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toBe(`${GRAPH_OFF}agents:\n  roster:\n    - name: kept\n`);
		await updateAuthSetting(alias, "mode", "local");
		expect(await readAuthSetting(dir, "mode")).toBe("local");
		expect(save(alias, [GRAPH_ON]).saves[0]).toMatchObject({ status: 200 });
		expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toBe(GRAPH_ON);
	});

	it("warns about a removed agent only while agent.yaml lists it or cannot be checked", async () => {
		const roster = (name: string) => `agents:\n  roster:\n    - name: ${name}\n`;
		for (const [text, warning] of [
			[roster("gone"), "still lists it"],
			["agents: [", "could not be checked"],
			[roster("kept"), null],
			[GRAPH_OFF, null],
		] as const) {
			const dir = workspace(text);
			const result = await removedAgentRosterWarning(dir, "gone");
			if (warning === null) expect(result).toBeUndefined();
			else {
				expect(result).toContain(warning);
				expect(result).toContain("agent.yaml");
			}
		}
	});

	it.skipIf(process.platform === "win32")("prunes a linked agent.yaml in place but refuses auth edits", async () => {
		const target = join(workspace(`agents:\n  roster:\n    - name: gone\n    - name: kept\n`), "agent.yaml");
		chmodSync(target, 0o640);
		const dir = workspace();
		symlinkSync(target, join(dir, "agent.yaml"));
		await pruneAgentRosterProjection(dir, ["gone"]);
		const pruned = "agents:\n  roster:\n    - name: kept\n";
		expect(readFileSync(target, "utf8")).toBe(pruned);
		expect(lstatSync(join(dir, "agent.yaml")).isSymbolicLink()).toBe(true);
		expect(statSync(target).mode & 0o777).toBe(0o640);
		await expect(updateAuthSetting(dir, "mode", "team")).rejects.toMatchObject({ reason: "config_symlink" });
		await expect(publishRuntimeConfig(dir, GRAPH_ON)).rejects.toMatchObject({ reason: "config_symlink" });
		expect(readFileSync(target, "utf8")).toBe(pruned);
	});

	it.skipIf(process.platform === "win32")("makes agent.yaml private when the daemon edits it", async () => {
		const dir = workspace(GRAPH_OFF);
		const file = join(dir, "agent.yaml");
		chmodSync(file, 0o644);
		await publishRuntimeConfig(dir, GRAPH_ON);
		expect(readFileSync(file, "utf8")).toBe(GRAPH_ON);
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});
});
