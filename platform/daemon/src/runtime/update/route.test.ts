import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";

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

describe("POST /api/update/run without a target version", () => {
	const reason = "npm registry lookup failed (503)";
	const run = (npm: string, pending?: string): Record<string, unknown> => {
		const script = `
			import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
			import { tmpdir } from "node:os";
			import { join } from "node:path";
			import { Hono } from "hono";
			const workspace = mkdtempSync(join(tmpdir(), "signet-update-run-"));
			process.env.SIGNET_PATH = workspace;
			writeFileSync(join(workspace, "agent.yaml"), "updates:\\n  channel: nightly\\n");
			globalThis.fetch = async () => ${npm};
			const update = await import(${JSON.stringify(join(__dirname, "system.ts"))});
			const { registerMiscRoutes } = await import(${JSON.stringify(join(__dirname, "../../http/routes/misc-routes.ts"))});
			update.initUpdateSystem("1.0.0", workspace);
			const pending = ${JSON.stringify(pending ?? null)};
			if (pending) {
				await update.finalizeSuccessfulUpdateInstall(
					pending,
					"",
					{ installMethod: "native", activeExecutablePath: "/signet" },
					{
						syncWorkspaceSourceRepoAsync: async () => ({ status: "current", path: workspace, message: "" }),
						updateDesktopInstallAfterUpdate: async () => ({ status: "skipped", message: "" }),
					},
				);
			}
			const app = new Hono();
			registerMiscRoutes(app);
			const response = await app.request("/api/update/run", { method: "POST" });
			console.log(JSON.stringify(await response.json()));
			rmSync(workspace, { recursive: true, force: true });
			process.exit(0);
		`;
		const output = execFileSync(process.execPath, ["--eval", script], {
			cwd: __dirname,
			encoding: "utf8",
			timeout: 20_000,
		});
		return JSON.parse(output.trim().split("\n").at(-1) ?? "");
	};
	const failed = `new Response("", { status: 503 })`;
	const latest = (version: string): string => `Response.json({ version: "${version}" })`;

	it("does not install a release older than the one waiting for a restart", () => {
		expect(run(latest("1.1.0"), "1.2.0")).toMatchObject({
			success: true,
			restartRequired: true,
			installedVersion: "1.2.0",
		});
	}, 30_000);

	it("reports the running version when it is newer than the release", () => {
		expect(run(latest("0.9.9"))).toMatchObject({ success: true, restartRequired: false, installedVersion: "1.0.0" });
	}, 30_000);

	it("reports a failed check with its reason and no installed update (#2566)", () => {
		expect(run(failed)).toMatchObject({
			success: false,
			errorCode: "check_failed",
			message: `Could not check for updates: ${reason}`,
		});
	}, 30_000);

	it.each([undefined, "1.1.0"])(
		"treats an unusable version as a failed check (pending %s)",
		(pending) => {
			const result = run(latest("0.9"), pending);

			expect(result).toMatchObject(
				pending ? { success: true, installedVersion: pending } : { errorCode: "check_failed" },
			);
			expect(result.message).toContain("unusable version '0.9'");
		},
		30_000,
	);

	it("reports the current version", () => {
		expect(run(latest("1.0.0"))).toMatchObject({ success: true, restartRequired: false, installedVersion: "1.0.0" });
	}, 30_000);

	it.each([
		["is the latest", latest("1.1.0"), "Update 1.1.0 installed. Restart daemon to apply."],
		[
			"cannot be compared",
			failed,
			`Update 1.1.0 installed. Restart daemon to apply. Could not check for a newer version: ${reason}`,
		],
	])(
		"keeps an installed update waiting for restart when it %s",
		(_name, npm, message) => {
			expect(run(npm, "1.1.0")).toMatchObject({ success: true, restartRequired: true, message });
		},
		30_000,
	);
});

describe("update settings and the config lock", () => {
	const module = (path: string) => JSON.stringify(join(__dirname, path));
	const run = (body: string): Record<string, unknown> => {
		const script = `
			import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
			import { tmpdir } from "node:os";
			import { join } from "node:path";
			import { Hono } from "hono";
			import { withFileLock } from "@signet/core/private-state";
			const workspace = mkdtempSync(join(tmpdir(), "signet-update-lock-"));
			process.env.SIGNET_PATH = workspace;
			const file = join(workspace, "agent.yaml");
			const read = () => readFileSync(file, "utf8");
			writeFileSync(file, "configVersion: 10\\nupdates:\\n  auto_install: false\\n  channel: stable\\n");
			const update = await import(${module("system.ts")});
			const { openRuntimeConfig } = await import(${module("../../config/runtime-config-store.ts")});
			const { registerMiscRoutes } = await import(${module("../../http/routes/misc-routes.ts")});
			const { registerPipelineRoutes } = await import(${module("../../http/routes/pipeline-routes.ts")});
			const { failure } = await import(${module("../../auth/identity-middleware.ts")});
			const { updateAuthSetting } = await import(${module("../../config/runtime-file.ts")});
			update.initUpdateSystem("1.0.0", workspace);
			openRuntimeConfig(workspace);
			const app = new Hono();
			app.use("*", async (c, next) => {
				c.set("principal", { permissions: new Set(["admin"]), boundAgentId: null, allowedProjects: null });
				await next();
			});
			app.post("/auth-setting", async (c) => {
				try {
					return c.json(await updateAuthSetting(workspace, "trustedProxies", ["127.0.0.1"]));
				} catch (error) {
					return failure(c, error);
				}
			});
			registerMiscRoutes(app);
			registerPipelineRoutes(app);
			const post = async (path, body) => {
				const response = await app.request(path, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
				return { status: response.status, retry: response.headers.get("retry-after"), ...(await response.json()) };
			};
			const holdLock = (hold) => withFileLock(join(workspace, ".pipeline-config.lock"), hold);
			const live = () => ({ channel: update.getUpdateState().config.channel, timer: update.getUpdateState().timerActive });
			const result = await (async () => { ${body} })();
			console.log(JSON.stringify(result));
			rmSync(workspace, { recursive: true, force: true });
			process.exit(0);
		`;
		const output = execFileSync(process.execPath, ["--eval", script], {
			cwd: __dirname,
			encoding: "utf8",
			timeout: 40_000,
		});
		return JSON.parse(output.trim().split("\n").at(-1) ?? "");
	};

	it("keeps a change that another writer saved while the update setting waited", () => {
		const result = run(`
			let saving;
			await holdLock(async () => {
				const before = read();
				saving = post("/api/update/config", { channel: "nightly" });
				await Bun.sleep(500);
				writeFileSync(file, before.replace("auto_install: false", "auto_install: false\\n  check_interval: 900") + "agent:\\n  name: Kept\\n");
			});
			const { status, persisted, config } = await saving;
			return { status, persisted, config, text: read(), live: live() };
		`);
		expect(result).toMatchObject({
			status: 200,
			persisted: true,
			config: { channel: "nightly", checkInterval: 900 },
			live: { channel: "nightly" },
		});
		expect(parseDocument(String(result.text)).toJS()).toMatchObject({
			agent: { name: "Kept" },
			updates: { channel: "nightly", check_interval: 900 },
		});
	}, 50_000);

	it("refuses settings that cannot be saved and leaves the updater alone", () => {
		const result = run(`
			const attempts = {};
			const request = { channel: "nightly", autoInstall: true };
			const good = read();
			writeFileSync(file, "agent: [\\n");
			attempts.invalid = await post("/api/update/config", request);
			rmSync(file);
			attempts.missing = await post("/api/update/config", request);
			const elsewhere = join(workspace, "read-only");
			mkdirSync(elsewhere);
			writeFileSync(join(elsewhere, "agent.yaml"), good);
			symlinkSync(join(elsewhere, "agent.yaml"), file);
			chmodSync(elsewhere, 0o500);
			if (process.getuid?.() !== 0 && process.platform !== "win32") {
				attempts.readOnly = await post("/api/update/config", request);
			}
			chmodSync(elsewhere, 0o700);
			return { attempts, text: read() === good, live: live() };
		`);
		expect(result).toMatchObject({
			attempts: {
				invalid: { status: 400, success: false, error: expect.stringContaining("invalid YAML") },
				missing: { status: 404, success: false, error: "No Signet config file found" },
			},
			text: true,
			live: { channel: "stable", timer: false },
		});
		for (const attempt of Object.values(Object(result.attempts))) expect(attempt).toMatchObject({ success: false });
	}, 50_000);

	it("answers 503 with a retry hint when the lock stays busy", () => {
		const result = run(`
			const before = read();
			let replies;
			const pending = [
				["/api/update/config", { channel: "nightly" }],
				["/api/config", { file: "agent.yaml", content: "agent:\\n  name: Late\\n" }],
				["/api/pipeline/pause", {}],
				["/auth-setting", {}],
			];
			await holdLock(async () => {
				replies = await Promise.all(pending.map(([path, body]) => post(path, body)));
			});
			return { replies, unchanged: read() === before, live: live() };
		`);
		expect(result.replies).toHaveLength(4);
		for (const reply of [result.replies].flat()) {
			expect(reply).toMatchObject({ status: 503, reason: "config_busy", retry: "5" });
			expect(reply).toMatchObject({ error: expect.stringContaining("try again") });
		}
		expect(result).toMatchObject({ unchanged: true, live: { channel: "stable", timer: false } });
	}, 50_000);
});

describe("update channel config route", () => {
	it("replaces the updates block of a CRLF agent.yaml (#2569)", () => {
		const script = `
			import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
			import { tmpdir } from "node:os";
			import { join } from "node:path";
			import { Hono } from "hono";
			const workspace = mkdtempSync(join(tmpdir(), "signet-update-route-"));
			process.env.SIGNET_PATH = workspace;
			const file = join(workspace, "agent.yaml");
			writeFileSync(file, ["configVersion: 9", "updates:", "  auto_install: false", "  channel: stable", ""].join("\\r\\n"));
			const { initUpdateSystem } = await import(${JSON.stringify(join(__dirname, "system.ts"))});
			const { registerMiscRoutes } = await import(${JSON.stringify(join(__dirname, "../../http/routes/misc-routes.ts"))});
			initUpdateSystem("1.0.0", workspace);
			const app = new Hono();
			registerMiscRoutes(app);
			const response = await app.request("/api/update/config", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ channel: "nightly" }),
			});
			const { persisted } = await response.json();
			console.log(JSON.stringify({ persisted, text: readFileSync(file, "utf8") }));
			rmSync(workspace, { recursive: true, force: true });
			process.exit(0);
		`;
		const output = execFileSync(process.execPath, ["--eval", script], { encoding: "utf8", timeout: 20_000 });
		const { persisted, text } = JSON.parse(output.trim().split("\n").at(-1) ?? "");
		const document = parseDocument(text);
		expect(persisted).toBe(true);
		expect(document.errors.map(({ message }) => message)).toEqual([]);
		expect(document.getIn(["updates", "channel"])).toBe("nightly");
	}, 30_000);

	it("accepts and validates channel updates", () => {
		const routeBody = mustMatch(DAEMON_SRC, /app\.post\("\/api\/update\/config"[\s\S]*?\}\);/);
		expect(routeBody).toContain("channelRaw");
		expect(routeBody).toContain("parseUpdateChannel(channelRaw)");
		expect(routeBody).toContain("channel must be stable or nightly");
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
		const callSite = mustMatch(CLI_SRC, /"\/api\/update\/run"[\s\S]*?fetchDaemonResult[\s\S]*?\);/);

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
