import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DAEMON_SRC = readFileSync(join(__dirname, "../../http/routes/misc-routes.ts"), "utf-8");
const CLI_SRC = readFileSync(join(__dirname, "../../../../../surfaces/cli/src/commands/update.ts"), "utf-8");

function mustMatch(src: string, pattern: RegExp): string {
	const match = src.match(pattern);
	expect(match).not.toBeNull();
	if (!match) {
		throw new Error(`expected source to match ${pattern}`);
	}
	return match[0];
}

describe("Bug 7: /api/update/run accepts targetVersion in body", () => {
	it("reads targetVersion from request body without checking for updates", () => {
		const script = `
			import { mock } from "bun:test";
			import { Hono } from "hono";
			const updatePath = ${JSON.stringify(join(__dirname, "system.ts"))};
			const actual = await import(updatePath);
			let checks = 0;
			mock.module(updatePath, () => ({
				...actual,
				checkForUpdates: async () => { checks++; throw new Error("unexpected update lookup"); },
				runUpdate: async (targetVersion) => ({ success: true, targetVersion }),
			}));
			const { registerMiscRoutes } = await import(${JSON.stringify(join(__dirname, "../../http/routes/misc-routes.ts"))});
			const app = new Hono();
			registerMiscRoutes(app);
			const response = await app.request("/api/update/run", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ targetVersion: "1.2.3" }),
			});
			console.log(JSON.stringify({ status: response.status, body: await response.json(), checks }));
			process.exit(0);
		`;
		const output = execFileSync(process.execPath, ["--eval", script], { encoding: "utf8", timeout: 5000 });
		expect(JSON.parse(output)).toEqual({
			status: 200,
			body: { success: true, targetVersion: "1.2.3" },
			checks: 0,
		});
	});
});

describe("update channel config route", () => {
	it("accepts and validates channel updates", () => {
		const routeBody = mustMatch(DAEMON_SRC, /app\.post\("\/api\/update\/config"[\s\S]*?\}\);/);
		expect(routeBody).toContain("channelRaw");
		expect(routeBody).toContain("parseUpdateChannel(channelRaw)");
		expect(routeBody).toContain("channel must be stable or nightly");
		expect(routeBody).toContain("setUpdateConfig({ autoInstall, checkInterval, channel");
	});
});

describe("Bug 1: CLI gives update/run enough time for desktop refresh", () => {
	it("fetchFromDaemon for /api/update/run uses the shared install timeout", () => {
		const callSite = mustMatch(CLI_SRC, /fetchFromDaemon[\s\S]*?\/api\/update\/run[\s\S]*?\);/);
		expect(CLI_SRC).toContain("const UPDATE_INSTALL_TIMEOUT_MS = 15 * 60_000");
		expect(callSite).toContain("UPDATE_INSTALL_TIMEOUT_MS");
		expect(callSite).toContain('method: "POST"');
	});

	it("CLI sends targetVersion in request body", () => {
		const callSite = mustMatch(CLI_SRC, /fetchFromDaemon[\s\S]*?\/api\/update\/run[\s\S]*?\);/);

		expect(callSite).toContain("targetVersion");
		expect(callSite).toContain("JSON.stringify");
		expect(callSite).toContain("Content-Type");
	});

	it("CLI reports skipped desktop refresh reasons", () => {
		expect(CLI_SRC).toContain('data.desktopUpdate?.status === "skipped"');
		expect(CLI_SRC).toContain("Desktop: ${data.desktopUpdate.message}");
	});

	it("CLI prints why a desktop refresh failed", () => {
		expect(CLI_SRC).toContain("if (data.desktopUpdate.output) console.log(chalk.dim(data.desktopUpdate.output));");
	});

	it("CLI exposes stable/nightly update channel management", () => {
		expect(CLI_SRC).toContain('.command("channel [channel]")');
		expect(CLI_SRC).toContain("stable = default tested releases");
		expect(CLI_SRC).toContain("Nightly tracks @next builds");
	});
});
