import "../../../../tests/support/connector-safety.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Command } from "commander";
import type { DaemonFetchResult } from "../lib/daemon.js";
import { registerUpdateCommands } from "./update.js";

let workspace = "";
const originalEnv = { ...process.env };
beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "signet-update-"));
	process.env.HOME = workspace;
	process.env.HERMES_HOME = join(workspace, "hermes");
	process.env.XDG_CONFIG_HOME = join(workspace, "config");
	delete process.env.HERMES_REPO;
	delete process.env.CLAUDE_CONFIG_DIR;
});
const originalExit = process.exit;
const originalLog = console.log;
const originalError = console.error;

afterEach(() => {
	process.exit = originalExit;
	console.log = originalLog;
	console.error = originalError;
	mock.restore();
	for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
	Object.assign(process.env, originalEnv);
	rmSync(workspace, { recursive: true, force: true });
});

function makeProgram(
	offlineRequest: (path: string, opts?: RequestInit) => Promise<unknown>,
	reconcileDaemon?: () => Promise<boolean>,
	daemonResult: Extract<DaemonFetchResult<never>, { ok: false }> = {
		ok: false,
		reason: "offline",
		refused: true,
	},
) {
	const calls: Array<{ path: string; opts?: RequestInit }> = [];
	const posted: unknown[] = [];
	const program = new Command();
	registerUpdateCommands(program, {
		AGENTS_DIR: workspace,
		MAX_AUTO_UPDATE_INTERVAL: 604800,
		MIN_AUTO_UPDATE_INTERVAL: 300,
		configureHarnessHooks: async () => {},
		fetchFromDaemon: async () => null,
		fetchDaemonResult: async (_path, opts) => {
			posted.push(opts?.body);
			return daemonResult;
		},
		getSkillsSourceDir: () => "/tmp/skills",
		getTemplatesDir: () => "/tmp/templates",
		connectedHarnesses: async () => [],
		reconcileDaemon,
		offline: {
			request: async <T>(path: string, opts?: RequestInit) => {
				calls.push({ path, opts });
				return (await offlineRequest(path, opts)) as T;
			},
		},
		syncBuiltinSkills: () => ({ installed: [], updated: [], skipped: [] }),
	});
	return { calls, posted, program };
}

async function invoke(program: Command, args: string[]): Promise<string> {
	const output: string[] = [];
	console.log = ((...values: unknown[]) => output.push(values.join(" "))) as typeof console.log;
	console.error = ((...values: unknown[]) => output.push(values.join(" "))) as typeof console.error;
	await program.parseAsync(["node", "signet", ...args]);
	return output.join("\n");
}

describe("daemon-off update command fallback regressions", () => {
	test.each([
		[
			"check --force",
			["update", "check", "--force"],
			"/api/update/check?force=true",
			{ currentVersion: "0.211.3", latestVersion: "0.211.3" },
			"Version: v0.211.3",
		],
		[
			"status",
			["update", "status"],
			"/api/update/config",
			{ autoInstall: false, checkInterval: 600, channel: "stable" },
			"Update Status",
		],
		["channel", ["update", "channel"], "/api/update/config", { channel: "nightly" }, "Update channel: nightly"],
		[
			"enable",
			["update", "enable", "--interval", "600"],
			"/api/update/config",
			{ success: true },
			"Auto-update enabled",
		],
		["disable", ["update", "disable"], "/api/update/config", { success: true }, "Auto-update disabled"],
		[
			"install",
			["update", "install"],
			"/api/update/run",
			{ success: true, message: "Update installed" },
			"Installing v0.211.4...",
		],
	] as const)(
		"%s invokes the offline request and renders its result",
		async (_name, args, expectedPath, result, expectedOutput) => {
			const { calls, program } = makeProgram(async (path) => {
				if (path === "/api/update/check?force=true") {
					return args[1] === "install"
						? { updateAvailable: true, latestVersion: "0.211.4" }
						: { updateAvailable: false, ...result };
				}
				if (path === "/api/update/config") return result;
				if (path === "/api/update/run") return result;
				return null;
			});
			const output = await invoke(program, [...args]);
			expect(calls.some((call) => call.path === expectedPath)).toBe(true);
			expect(output).toContain(expectedOutput);
		},
	);

	test.each([
		["channel", ["update", "channel", "nightly"]],
		["enable", ["update", "enable"]],
		["disable", ["update", "disable"]],
	] as const)("%s fails with the daemon's reason and never writes around it", async (_name, args) => {
		for (const [result, reason] of [
			[{ ok: false, reason: "http", status: 503, error: "agent.yaml is busy" }, "agent.yaml is busy"],
			[{ ok: false, reason: "timeout" }, "did not answer"],
			[{ ok: false, reason: "offline", refused: false }, "did not answer"],
		] as const) {
			const { calls, program } = makeProgram(async () => ({ success: true }), undefined, result);
			await expect(invoke(program, [...args])).rejects.toThrow(reason);
			expect(calls).toEqual([]);
		}
	});

	test("startup/reconciliation failure reaches the command dependency boundary", async () => {
		const exits: unknown[] = [];
		process.exit = ((code?: number) => {
			exits.push(code);
		}) as typeof process.exit;
		const reconcileDaemon = mock(async () => false);
		const { calls, program } = makeProgram(async () => ({ success: true }), reconcileDaemon);
		await invoke(program, ["update", "enable"]);
		expect(reconcileDaemon).toHaveBeenCalledTimes(1);
		expect(exits).toEqual([1]);
		expect(calls).toHaveLength(1);
	});
});

describe("update install", () => {
	const available = { updateAvailable: true, latestVersion: "0.211.4" };
	const run = async (
		check: Record<string, unknown>,
		daemonResult?: Extract<DaemonFetchResult<never>, { ok: false }>,
	) => {
		const exits: unknown[] = [];
		process.exit = ((code?: number) => {
			exits.push(code);
			throw new Error("exit");
		}) as typeof process.exit;
		const { calls, posted, program } = makeProgram(
			async (path) => (path === "/api/update/run" ? { success: true, message: "Update installed" } : check),
			undefined,
			daemonResult,
		);
		const spun: string[] = [];
		const write = process.stderr.write;
		process.stderr.write = ((chunk: string | Uint8Array) => {
			spun.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		const lines: string[] = [];
		console.log = ((...values: unknown[]) => lines.push(values.join(" "))) as typeof console.log;
		console.error = console.log;
		try {
			await program.parseAsync(["node", "signet", "update", "install"]).catch((error: unknown) => {
				if (!(error instanceof Error && error.message === "exit")) throw error;
			});
			return {
				output: `${lines.join("\n")}\n${spun.join("")}`,
				exits,
				installed: calls.some((call) => call.path === "/api/update/run"),
				posted,
				body: calls.find((call) => call.path === "/api/update/run")?.opts?.body,
			};
		} finally {
			process.stderr.write = write;
		}
	};

	test("a failed check exits nonzero with the reason and installs nothing (#2566)", async () => {
		const { output, exits, installed } = await run({
			updateAvailable: false,
			latestVersion: null,
			checkError: "npm 503",
		});

		expect(exits).toEqual([1]);
		expect(output).toContain("Could not check for updates: npm 503");
		expect(output).not.toContain("latest version");
		expect(installed).toBe(false);
	});

	test("a failed check still reports an update that waits for a restart", async () => {
		const { output, exits, installed } = await run({
			updateAvailable: false,
			latestVersion: null,
			checkError: "npm 503",
			restartRequired: true,
			pendingVersion: "0.211.4",
		});

		expect(exits).toEqual([]);
		expect(output).toContain("Update already installed (v0.211.4)");
		expect(output).toContain("Could not check for a newer version: npm 503");
		expect(installed).toBe(false);
	});

	test.each<[string, Extract<DaemonFetchResult<never>, { ok: false }>, string]>([
		["an error", { ok: false, reason: "http", status: 502, error: "bad gateway" }, "no update result (bad gateway)"],
		["no answer in time", { ok: false, reason: "timeout" }, "no update result (timeout)"],
		["a dropped connection", { ok: false, reason: "offline", refused: false }, "no update result (offline)"],
	])("%s from the daemon starts no second install", async (_name, result, reason) => {
		const { output, exits, installed, posted } = await run(available, result);

		expect(exits).toEqual([1]);
		expect(posted).toEqual([JSON.stringify({ targetVersion: "0.211.4" })]);
		expect(output).toContain(reason);
		expect(output).toContain("signet update status");
		expect(output).not.toContain("Update failed");
		expect(installed).toBe(false);
	});

	test("a stopped daemon leaves the install to the CLI", async () => {
		const { exits, body } = await run(available);

		expect(exits).toEqual([]);
		expect(body).toBe(JSON.stringify({ targetVersion: "0.211.4" }));
	});
});

describe("update refreshes only connected harnesses", () => {
	test("a disconnected Claude Code stays disconnected after update install", async () => {
		const {
			connectHarness,
			connectedHarnesses,
			connectorRegistryKey,
			disconnectHarness,
			forgetConnection,
			recordConnection,
		} = await import("@signet/connector-base");
		const { createHarnessConnector } = await import("../../../../platform/daemon/src/harness/install/registry.js");
		const agents = join(workspace, "agents");
		mkdirSync(join(agents, "skills"), { recursive: true });
		mkdirSync(join(workspace, ".claude"), { recursive: true });
		writeFileSync(join(workspace, ".claude", "settings.json"), '{"model":"opus"}\n');
		const claude = await createHarnessConnector("claude-code");
		if (!claude) throw new Error("missing claude-code");
		await connectHarness(claude, agents);
		await recordConnection(connectorRegistryKey("claude-code"), {}, { url: "http://127.0.0.1:9" });
		await disconnectHarness(claude, agents);
		await forgetConnection(connectorRegistryKey("claude-code"));
		const configured: string[] = [];
		const deps = {
			AGENTS_DIR: agents,
			MAX_AUTO_UPDATE_INTERVAL: 604800,
			MIN_AUTO_UPDATE_INTERVAL: 300,
			configureHarnessHooks: async (harness: string) => {
				configured.push(harness);
			},
			connectedHarnesses: () => connectedHarnesses(["claude-code"], (id) => createHarnessConnector(id)),
			isOpenClawInstalled: () => false,
			isOhMyPiInstalled: () => false,
			isPiInstalled: () => false,
			fetchFromDaemon: async () => null,
			fetchDaemonResult: async () => ({ ok: false, reason: "offline", refused: true }) as const,
			getSkillsSourceDir: () => join(workspace, "none"),
			getTemplatesDir: () => join(workspace, "none"),
			offline: {
				request: async <T>(path: string): Promise<T> =>
					(path === "/api/update/run"
						? { success: true, message: "Update installed" }
						: { updateAvailable: true, latestVersion: "0.211.4" }) as T,
			},
			syncBuiltinSkills: () => ({ installed: [], updated: [], skipped: [] }),
		};
		const program = new Command();
		registerUpdateCommands(program, deps);
		await invoke(program, ["update", "install"]);
		expect(configured).toEqual([]);
		expect(readFileSync(join(workspace, ".claude", "settings.json"), "utf-8")).toBe('{"model":"opus"}\n');
	});
});
