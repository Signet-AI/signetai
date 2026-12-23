import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("installs through a worker thread without spawning the Signet runtime", () => {
	const home = mkdtempSync(join(tmpdir(), "signet-install-proof-"));
	const fixture = join(home, "proof.ts");
	writeFileSync(
		fixture,
		`
 import { strict as assert } from "node:assert";
 import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
 import { Hono } from ${JSON.stringify(require.resolve("hono"))};
 import { installHarness, registerHarnessInstallRoutes } from ${JSON.stringify(join(import.meta.dir, "harness-install.ts"))};
 import { authConfig } from ${JSON.stringify(join(import.meta.dir, "state.ts"))};
 const routeSource = readFileSync(${JSON.stringify(join(import.meta.dir, "harness-install.ts"))}, "utf8");
 assert.match(routeSource, /new Worker/);
 assert.doesNotMatch(routeSource, /process\\.execPath|spawnHidden|SIGNET_INSTALL_HARNESS/);
 const app = new Hono(); registerHarnessInstallRoutes(app);
 authConfig.mode = "team";
 assert.equal((await app.request("/api/harnesses/claude-code/connect", {method:"POST"})).status, 403);
 authConfig.mode = "local";
 assert.equal((await app.request("/api/harnesses/unknown/connect", {method:"POST"})).status, 400);
 assert.equal((await app.request("/api/harnesses/claude-code/connect", {method:"POST"})).status, 200);
 assert.ok(readFileSync(${JSON.stringify(join(home, ".claude", "settings.json"))}, "utf8").includes("hook session-start"));
 const confirmation = await app.request("/api/harnesses/claude-code/reinitialize", {method:"POST"});
 assert.equal(confirmation.status, 400);
 assert.equal((await confirmation.json()).confirmationRequired, true);
 const repair = await app.request("/api/harnesses/claude-code/repair", {method:"POST"});
 assert.equal(repair.status, 200);
 assert.equal((await repair.json()).action, "repair");
 const reinitialize = await app.request("/api/harnesses/claude-code/reinitialize", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({confirm:true})});
 assert.equal(reinitialize.status, 200);
 assert.equal((await reinitialize.json()).action, "reinitialize");
 const disconnectResult = await app.request("/api/harnesses/claude-code/disconnect", {method:"POST"});
 assert.equal(disconnectResult.status, 200);
 assert.equal(existsSync(${JSON.stringify(join(home, ".claude", "settings.json"))}), false);
 authConfig.mode = "team";
 assert.equal((await app.request("/api/harnesses/claude-code/disconnect", {method:"POST"})).status, 403);
 authConfig.mode = "local";
 await installHarness("claude-code", new AbortController().signal);
 const config = ${JSON.stringify(join(home, ".openclaw", "openclaw.json"))};
 mkdirSync(${JSON.stringify(join(home, ".openclaw"))}); writeFileSync(config, "{}\\n");
 const bin = ${JSON.stringify(join(home, "slow-bin"))}; mkdirSync(bin);
 for (const name of ["bun", "npm", "pnpm", "yarn"]) writeFileSync(bin + "/" + name, "#!/bin/sh\\ncase \\"$*\\" in *signet-memory-openclaw@*) touch " + bin + "/started; exec sleep 30;; esac\\n", {mode: 0o755});
 process.env.PATH = bin + ":" + process.env.PATH;
 const cancel = new AbortController(); const started = Date.now();
 const pending = installHarness("openclaw", cancel.signal);
 while (!existsSync(bin + "/started") && Date.now() - started < 10_000) await Bun.sleep(20);
 assert.notEqual(readFileSync(config, "utf8"), "{}\\n");
 cancel.abort();
 await assert.rejects(pending, /cancelled/);
 assert.equal(readFileSync(config, "utf8"), "{}\\n");
 await installHarness("openclaw", new AbortController().signal, "disconnect");
 assert.ok(Date.now() - started < 12_000);
 console.log("permission, worker-thread installation, and no internal runtime spawn passed");
 const {logger} = await import(${JSON.stringify(join(import.meta.dir, "../../runtime/logging/logger.ts"))}); logger.shutdown();
 `,
	);
	try {
		const result = spawnSync(process.execPath, [fixture], {
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				SIGNET_PATH: join(home, ".agents"),
			},
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(result.status, result.stdout + result.stderr).toBe(0);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}, 40_000);
