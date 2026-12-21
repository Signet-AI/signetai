import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDaemonLaunchSpec } from "./daemon-launch-spec";
import { buildLaunchdDaemonPlist, buildSystemdDaemonStartArgs } from "./runtime";

describe("daemon launch spec", () => {
	it("keeps the caller's SIGNET_PORT instead of the default port (#2370)", () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-launch-spec-"));
		const daemonPath = join(dir, "signet-daemon");
		writeFileSync(daemonPath, "");
		try {
			const spec = resolveDaemonLaunchSpec({ SIGNET_PORT: "4123" }, { runtime: "compiled", daemonPath });
			expect(spec).toEqual({ runtime: "compiled", daemonPath, port: 4123 });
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

	it("forwards every SIGNET_* override through systemd and launchd with launcher values winning (#2371)", () => {
		const input = {
			daemonPath: "/opt/signet/signet-daemon",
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
				OPENAI_API_KEY: "not-forwarded",
			},
		};
		const args = buildSystemdDaemonStartArgs(input);
		const plist = buildLaunchdDaemonPlist(input).replace(/>\s+</g, "><");
		for (const [key, value] of [
			["SIGNET_DB_OWNER_START_TIMEOUT_MS", "90000"],
			["SIGNET_MAX_LLM_CONCURRENCY", "3"],
			["SIGNET_PORT", "4123"],
			["SIGNET_PATH", "/sandbox/.agents"],
		]) {
			expect(args.filter((arg) => arg.startsWith(`--setenv=${key}=`))).toEqual([`--setenv=${key}=${value}`]);
			expect(plist).toContain(`<key>${key}</key><string>${value}</string>`);
		}
		expect(args.join(" ")).not.toContain("OPENAI_API_KEY");
		expect(plist).not.toContain("OPENAI_API_KEY");
	});
});
