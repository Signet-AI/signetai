import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePrimaryPackageManager, resolveStartupIdentityFiles } from "@signet/core";
import { loadIdentity } from "../harness/identity/context";
import { loadDashboardIdentity } from "../http/routes/dashboard-identity";
import { readRuntimeConfig } from "./memory-config";
import { openRuntimeConfig, reloadRuntimeConfig } from "./runtime-config-store";
import { configuredAgent, configuredHarnesses, configuredIdentityMode } from "./workspace-settings";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GOOD = [
	"harnesses:",
	"  - codex",
	"agent:",
	"  name: Alpha",
	"  description: first",
	"  created: 2026-01-01",
	"install:",
	"  primary_package_manager: bun",
	"identity:",
	"  startup:",
	"    load:",
	"      - SOUL.md",
	"",
].join("\n");

const NEXT = [
	"harnesses:",
	"  - pi",
	"agent:",
	"  name: Beta",
	"  description: second",
	"  created: 2026-02-02",
	"install:",
	"  primary_package_manager: pnpm",
	"identity:",
	"  mode: off",
	"",
].join("\n");

function workspace(): string {
	const dir = mkdtempSync(join(tmpdir(), "signet-request-time-config-"));
	dirs.push(dir);
	writeFileSync(join(dir, "agent.yaml"), GOOD);
	openRuntimeConfig(dir);
	return dir;
}

function observed(dir: string) {
	return {
		harnesses: configuredHarnesses(dir),
		dashboard: loadDashboardIdentity(dir).name,
		identity: loadIdentity(dir).name,
		agent: configuredAgent(dir).created,
		mode: configuredIdentityMode(dir),
		startup: resolveStartupIdentityFiles(dir, readRuntimeConfig(dir).yaml).map((entry) => entry.path),
		packageManager: resolvePrimaryPackageManager({
			agentsDir: dir,
			agentConfig: readRuntimeConfig(dir).yaml,
			commandExists: () => true,
			execPath: "/nonexistent/signet",
			env: {},
		}).configuredFamily,
	};
}

describe("request-time agent.yaml readers use the runtime config snapshot", () => {
	it("keep the last good values after a rejected edit", () => {
		const dir = workspace();
		const before = observed(dir);
		writeFileSync(join(dir, "agent.yaml"), `${NEXT}memory:\n  pipelineV2:\n    reranker:\n      device: gpu\n`);
		expect(reloadRuntimeConfig(dir)?.valid).toBe(false);
		expect(observed(dir)).toEqual(before);
		expect(before.harnesses).toEqual(["codex"]);
		expect(before.dashboard).toBe("Alpha");
		expect(before.identity).toBe("Alpha");
		expect(before.startup).toEqual(["SOUL.md"]);
		expect(before.packageManager).toBe("bun");
	});

	it("follow a valid edit", () => {
		const dir = workspace();
		writeFileSync(join(dir, "agent.yaml"), NEXT);
		expect(reloadRuntimeConfig(dir)?.valid).toBe(true);
		const after = observed(dir);
		expect(after.harnesses).toEqual(["pi"]);
		expect(after.dashboard).toBe("Beta");
		expect(after.identity).toBe("Beta");
		expect(after.agent).toBe("2026-02-02");
		expect(after.mode).toBe("off");
		expect(after.startup).toEqual([]);
		expect(after.packageManager).toBe("pnpm");
	});
});

describe("POST /api/config", () => {
	it("applies a saved agent.yaml to the next request", () => {
		const dir = workspace();
		const script = `
			import { Hono } from "hono";
			const { openRuntimeConfig } = await import(${JSON.stringify(join(import.meta.dir, "runtime-config-store.ts"))});
			const { registerMiscRoutes } = await import(${JSON.stringify(join(import.meta.dir, "../http/routes/misc-routes.ts"))});
			const { loadMemoryConfig } = await import(${JSON.stringify(join(import.meta.dir, "memory-config.ts"))});
			const workspace = process.env.SIGNET_PATH;
			const before = openRuntimeConfig(workspace).memory.pipelineV2.graph.enabled;
			const app = new Hono();
			registerMiscRoutes(app);
			const response = await app.request("/api/config", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					file: "agent.yaml",
					content: "memory:\\n  pipelineV2:\\n    graph:\\n      enabled: false\\n",
				}),
			});
			const after = loadMemoryConfig(workspace).pipelineV2.graph.enabled;
			console.log(JSON.stringify({ status: response.status, before, after }));
			process.exit(0);
		`;
		const output = execFileSync(process.execPath, ["--eval", script], {
			encoding: "utf8",
			env: { ...process.env, SIGNET_PATH: dir },
			timeout: 20_000,
		});
		expect(JSON.parse(output.trim().split("\n").at(-1) ?? "")).toEqual({ status: 200, before: true, after: false });
	}, 30_000);
});
