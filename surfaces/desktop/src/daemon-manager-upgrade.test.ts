import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonOutputLogs, resolveWorkspaceLayout } from "@signet/core";
import { buildHermeticEnvironment } from "../../../scripts/run-hermetic-tests";
import { reservePort } from "../../../tests/support/reserve-port";

const daemonRoot = join(import.meta.dir, "../../../platform/daemon");
const roots: string[] = [];

const DESKTOP = `
Bun.plugin({
	name: "electron",
	setup: (build) => build.module("electron", () => ({ exports: { app: { isPackaged: false } }, loader: "object" })),
});
const { DaemonManager } = await import(${JSON.stringify(join(import.meta.dir, "daemon-manager.ts"))});
const manager = new DaemonManager({
	workspacePath: process.env.SIGNET_PATH,
	runtimePaths: {
		bunPath: () => process.execPath,
		daemonEntry: () => ${JSON.stringify(join(daemonRoot, "src/daemon.ts"))},
		daemonRoot: () => ${JSON.stringify(daemonRoot)},
	},
});
const deadline = Date.now() + 90_000;
process.on("exit", () => manager.shutdownOwned());
setTimeout(() => process.exit(1), 150_000);
let status;
while (status === undefined) {
	try {
		status = await manager.ensureStarted();
	} catch (error) {
		if (Date.now() > deadline || !String(error).includes("liveness check")) throw error;
	}
}
console.log(JSON.stringify(status));
await manager.stop();
process.exit(0);
`;

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
});

test("the daemon of the desktop app upgrades an old workspace while its logs are open (#2173)", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-desktop-upgrade-"));
	roots.push(root);
	const workspace = join(root, "workspace");
	mkdirSync(join(workspace, "memory"), { recursive: true });
	mkdirSync(join(workspace, ".daemon", "logs"), { recursive: true });
	writeFileSync(join(workspace, "memory", "memories.db"), "");
	writeFileSync(join(workspace, ".daemon", "logs", "old.log"), "kept");
	writeFileSync(join(workspace, "agent.yaml"), "configVersion: 9\nembedding:\n  provider: none\n");
	const env = {
		...buildHermeticEnvironment(process.env, root),
		LOCALAPPDATA: join(root, "local"),
		SIGNET_PATH: workspace,
		SIGNET_PORT: String(await reservePort()),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		SIGNET_TELEMETRY_OPTOUT: "1",
	};
	const desktop = Bun.spawn([process.execPath, "-e", DESKTOP], { env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(desktop.stdout).text(),
		new Response(desktop.stderr).text(),
		desktop.exited,
	]);
	expect(code, stderr).toBe(0);
	expect(JSON.parse(stdout)).toMatchObject({ ready: true, owned: true, mode: "bundled", workspacePath: workspace });

	const record = join(workspace, ".workspace-layout-upgrade.json");
	expect(existsSync(record) ? readFileSync(record, "utf8") : "").toBe("");
	expect(resolveWorkspaceLayout(workspace).version).toBe(2);
	expect(existsSync(join(workspace, ".daemon"))).toBe(false);
	expect(readFileSync(join(workspace, "runtime", "logs", "old.log"), "utf8")).toBe("kept");
	const { desktopOut } = daemonOutputLogs(workspace, process.platform, join(root, "home"), env.LOCALAPPDATA);
	expect(readFileSync(desktopOut, "utf8")).toContain("Workspace upgraded in place to layout v2");
	expect(readdirSync(join(workspace, "runtime", "logs")).includes("daemon.out.log")).toBe(process.platform !== "win32");
}, 180_000);
