import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("GET /api/harnesses reports the agent.yaml connection record", () => {
	const home = mkdtempSync(join(tmpdir(), "signet-harness-route-"));
	const fixture = join(home, "proof.ts");
	writeFileSync(
		fixture,
		`
import { strict as assert } from "node:assert";
import { Hono } from ${JSON.stringify(require.resolve("hono"))};
import { registerConnectorRoutes } from ${JSON.stringify(join(import.meta.dir, "connectors-routes.ts"))};
import { HARNESS_INSTALLERS } from ${JSON.stringify(join(import.meta.dir, "../../harness/install/registry.ts"))};
const app = new Hono();
registerConnectorRoutes(app);
const response = await app.request("/api/harnesses");
assert.equal(response.status, 200);
const body = await response.json();
assert.ok(Array.isArray(body.harnesses));
assert.ok(Array.isArray(body.connectors));
assert.ok(Array.isArray(body.configuredHarnesses));
assert.deepEqual(body.harnesses.map((h) => h.id).sort(), Object.keys(HARNESS_INSTALLERS).sort());
assert.deepEqual(body.connectors.map((connector) => connector.id).sort(), Object.keys(HARNESS_INSTALLERS).sort());
const codex = body.connectors.find((connector) => connector.id === "codex");
assert.equal(codex.configured, true);
assert.equal(codex.relevant, true);
assert.equal(codex.detected, false);
assert.equal(codex.capabilities.repair, true);
console.log("harness route contract passed");
const {logger} = await import(${JSON.stringify(join(import.meta.dir, "../../runtime/logging/logger.ts"))}); logger.shutdown();
`,
	);
	try {
		mkdirSync(join(home, "workspace"), { recursive: true });
		writeFileSync(join(home, "workspace", "agent.yaml"), "name: Example\nharnesses:\n  - codex\n");
		const result = spawnSync(process.execPath, [fixture], {
			env: { PATH: process.env.PATH, HOME: home, SIGNET_PATH: join(home, "workspace") },
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(result.status, result.stdout + result.stderr).toBe(0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}, 20_000);

test("POST /api/harnesses/regenerate projects the configured workspace into connected harnesses", () => {
	const home = mkdtempSync(join(tmpdir(), "signet-harness-regenerate-"));
	const fixture = join(home, "proof.ts");
	const workspace = join(home, "custom-workspace");
	writeFileSync(
		fixture,
		`
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { openRuntimeConfig } from ${JSON.stringify(join(import.meta.dir, "../../config/runtime-config-store.ts"))};
import { Hono } from ${JSON.stringify(require.resolve("hono"))};
import { registerConnectorRoutes } from ${JSON.stringify(join(import.meta.dir, "connectors-routes.ts"))};
const app = new Hono();
registerConnectorRoutes(app);
const response = await app.request("/api/harnesses/regenerate", { method: "POST" });
assert.equal(response.status, 200);
const body = await response.json();
assert.equal(body.success, true);
const projected = readFileSync(${JSON.stringify(join(home, ".config", "opencode", "AGENTS.md"))}, "utf8");
assert.ok(projected.includes("custom workspace instructions"));
assert.ok(projected.includes(${JSON.stringify(join(workspace, "AGENTS.md"))}));
assert.equal(existsSync(${JSON.stringify(join(home, ".gemini", "GEMINI.md"))}), false);
assert.deepEqual(body.skipped, []);
writeFileSync(${JSON.stringify(join(home, "other-workspace", "AGENTS.md"))}, "# other\\n");
writeFileSync(${JSON.stringify(join(home, ".config", "opencode", "AGENTS.md"))}, ${JSON.stringify(`# AUTO-GENERATED from ${join(home, "other-workspace", "AGENTS.md")} by Signet\n`)});
const foreign = await (await app.request("/api/harnesses/regenerate", { method: "POST" })).json();
assert.match(foreign.message, /Skipped opencode: installed for another workspace/);
assert.equal(foreign.skipped[0].harness, "opencode");
writeFileSync(${JSON.stringify(join(home, ".config", "opencode", "AGENTS.md"))}, projected);
openRuntimeConfig(${JSON.stringify(workspace)});
writeFileSync(${JSON.stringify(join(workspace, "AGENTS.md"))}, "# edited instructions\\n");
writeFileSync(${JSON.stringify(join(workspace, "agent.yaml"))}, "identity:\\n  mode: off\\nmemory:\\n  pipelineV2:\\n    reranker:\\n      device: gpu\\n");
const refused = await app.request("/api/harnesses/regenerate", { method: "POST" });
assert.equal(refused.status, 409);
assert.match((await refused.json()).error, /reranker\\.device/);
assert.equal(readFileSync(${JSON.stringify(join(home, ".config", "opencode", "AGENTS.md"))}, "utf8"), projected);
writeFileSync(${JSON.stringify(join(workspace, "agent.yaml"))}, "identity:\\n  mode: managed\\n");
rmSync(${JSON.stringify(join(workspace, "AGENTS.md"))});
const missing = await app.request("/api/harnesses/regenerate", { method: "POST" });
assert.equal(missing.status, 404);
assert.equal((await missing.json()).success, false);
console.log("regenerate route contract passed");
const {logger} = await import(${JSON.stringify(join(import.meta.dir, "../../runtime/logging/logger.ts"))}); logger.shutdown();
`,
	);
	try {
		mkdirSync(workspace, { recursive: true });
		mkdirSync(join(home, "other-workspace"));
		mkdirSync(join(home, ".gemini"), { recursive: true });
		mkdirSync(join(home, ".config", "signet"), { recursive: true });
		mkdirSync(join(home, ".config", "opencode", "plugins"), { recursive: true });
		writeFileSync(
			join(home, ".config", "opencode", "plugins", "signet.mjs"),
			"process.env.SIGNET_DAEMON_URL; // x-signet-runtime-path\n",
		);
		writeFileSync(join(workspace, "agent.yaml"), "name: Example\nidentity:\n  mode: managed\n");
		writeFileSync(join(workspace, "AGENTS.md"), "# custom workspace instructions\n");
		writeFileSync(
			join(home, ".config", "signet", "connectors.json"),
			JSON.stringify({ opencode: { url: "http://127.0.0.1:9" } }),
			{ mode: 0o600 },
		);
		const result = spawnSync(process.execPath, [fixture], {
			env: { PATH: process.env.PATH, HOME: home, SIGNET_PATH: workspace },
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(result.status, result.stdout + result.stderr).toBe(0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}, 20_000);
