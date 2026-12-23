import { describe, expect, it } from "bun:test";
import { launchdDaemonPlistPath } from "@signet/core";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveDaemonLaunchSpec } from "./daemon-launch-spec";
import { buildLaunchdDaemonPlist, buildSystemdDaemonStartArgs, writeLaunchdDaemonPlist } from "./runtime";

describe("daemon launch spec", () => {
	it("keeps the caller's SIGNET_PORT instead of the default port (#2370)", () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-launch-spec-"));
		const daemonPath = join(dir, "signet-daemon");
		writeFileSync(daemonPath, "");
		try {
			const spec = resolveDaemonLaunchSpec({ SIGNET_PORT: "4123" }, { runtime: "compiled", daemonPath });
			expect(spec).toEqual({
				runtime: "compiled",
				runtimeRequested: true,
				daemonPath,
				command: [daemonPath],
				port: 4123,
			});
			expect(resolveDaemonLaunchSpec({}, { runtime: "compiled", daemonPath }).port).toBe(3850);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects a missing bundle before anything is stopped (#2517)", () => {
		expect(() =>
			resolveDaemonLaunchSpec({ SIGNET_DAEMON_JS_PATH: "/nonexistent/daemon.js" }, { runtime: "bun-js" }),
		).toThrow();
	});

	it("forwards daemon settings but no credentials through systemd and launchd with launcher values winning (#2371)", () => {
		const credentials = [
			"SIGNET_API_KEY",
			"SIGNET_API_KEY_FILE",
			"SIGNET_TOKEN",
			"SIGNET_ADMIN_PASSWORD",
			"SIGNET_ADMIN_PASSWORD_HASH",
			"SIGNET_FUTURE_SECRET",
			"OPENAI_API_KEY",
		];
		const input = {
			daemonPath: "/opt/signet/signet-daemon",
			command: ["/opt/signet/signet-daemon"],
			runtime: "compiled" as const,
			agentsDir: "/sandbox/.agents",
			port: 4123,
			host: "127.0.0.1",
			bind: "127.0.0.1",
			startupLogPath: "/sandbox/.agents/.daemon/logs/startup.log",
			telemetryEnv: {
				SIGNET_DB_OWNER_START_TIMEOUT_MS: "90000",
				SIGNET_MAX_LLM_CONCURRENCY: "3",
				SIGNET_PORT: "9999",
				SIGNET_PATH: "/elsewhere",
				SIGNET_TELEMETRY_OPTOUT: "1",
				...Object.fromEntries(credentials.map((key) => [key, `value-of-${key}`])),
			},
		};
		const args = buildSystemdDaemonStartArgs(input);
		const plist = buildLaunchdDaemonPlist(input).replace(/>\s+</g, "><");
		for (const [key, value] of [
			["SIGNET_DB_OWNER_START_TIMEOUT_MS", "90000"],
			["SIGNET_MAX_LLM_CONCURRENCY", "3"],
			["SIGNET_TELEMETRY_OPTOUT", "1"],
			["SIGNET_PORT", "4123"],
			["SIGNET_PATH", "/sandbox/.agents"],
		]) {
			expect(args.filter((arg) => arg.startsWith(`--setenv=${key}=`))).toEqual([`--setenv=${key}=${value}`]);
			expect(plist).toContain(`<key>${key}</key><string>${value}</string>`);
		}
		expect(credentials.filter((key) => args.join(" ").includes(key))).toEqual([]);
		expect(credentials.filter((key) => plist.includes(key))).toEqual([]);
	});

	it("writes the launchd plist readable by its owner only", async () => {
		const home = mkdtempSync(join(tmpdir(), "signet-launch-plist-"));
		const agentsDir = join(home, ".agents");
		const input = {
			daemonPath: "/opt/signet/signet-daemon",
			command: ["/opt/signet/signet-daemon"],
			runtime: "compiled" as const,
			agentsDir,
			port: 4123,
			host: "127.0.0.1",
			bind: "127.0.0.1",
			startupLogPath: join(home, "startup.log"),
			telemetryEnv: {},
		};
		try {
			const existing = launchdDaemonPlistPath(agentsDir, home);
			mkdirSync(dirname(existing), { recursive: true });
			writeFileSync(existing, "old", { mode: 0o644 });
			expect(await writeLaunchdDaemonPlist(input, home)).toBe(existing);
			expect(statSync(existing).mode & 0o777).toBe(0o600);
			expect(readFileSync(existing, "utf8")).toBe(buildLaunchdDaemonPlist(input));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
