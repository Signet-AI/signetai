import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LAUNCHD_DAEMON_LABEL, launchdDaemonLegacyPlistPath, launchdDaemonPlistPath } from "@signet/core";
import { installFakeLaunchctl } from "../../../../../tests/support/fake-launchctl";
import {
	awaitReplacedDaemon,
	planDaemonLifecycle,
	registerDaemonLifecycle,
	REPLACED_DAEMON_PID_ENV,
	requestDaemonLifecycle,
} from "./lifecycle";

const input = { script: "/app/daemon.js", pid: 42, overrides: { SIGNET_PORT: "4000" } };

describe("daemon lifecycle plan (#1797)", () => {
	it("hands restart to launchd when it owns the process", () => {
		expect(planDaemonLifecycle("restart", { ...input, env: { SIGNET_DAEMON_SERVICE: "launchd" } })).toEqual({
			mode: "service-manager",
		});
	});

	it("spawns a replacement that waits for this pid before taking the lock", async () => {
		const plan = planDaemonLifecycle("restart", { ...input, env: { SIGNET_PORT: "1" } });
		if (plan.mode !== "replacement") throw new Error("expected a replacement plan");
		expect(plan.env[REPLACED_DAEMON_PID_ENV]).toBe("42");
		expect(plan.env.SIGNET_PORT).toBe("4000");
		let alive = 3;
		const slept: number[] = [];
		const env: NodeJS.ProcessEnv = { ...plan.env };
		expect(
			await awaitReplacedDaemon(
				env,
				() => alive-- > 0,
				async (ms) => {
					slept.push(ms);
				},
			),
		).toBe(true);
		expect(slept).toHaveLength(3);
		expect(env).not.toHaveProperty(REPLACED_DAEMON_PID_ENV);
		expect(
			await awaitReplacedDaemon(
				{ ...plan.env },
				() => true,
				async () => {},
				300,
			),
		).toBe(false);
	});

	it("never spawns for stop", () => {
		expect(planDaemonLifecycle("stop", { ...input, env: {} })).toEqual({ mode: "stop" });
	});
});

describe("daemon stop under launchd (#2637)", () => {
	let home: string;
	let agentsDir: string;
	let plist: string;
	let actions: string[];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "signet-lifecycle-launchd-"));
		agentsDir = join(home, ".agents");
		plist = launchdDaemonPlistPath(agentsDir, home);
		mkdirSync(dirname(plist), { recursive: true });
		writeFileSync(plist, "<plist></plist>");
		actions = [];
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	const register = (service: string | undefined, job?: string): void =>
		registerDaemonLifecycle(
			(action) => {
				actions.push(action);
				return { accepted: true, action, mode: "stop" };
			},
			{ agentsDir, env: { SIGNET_DAEMON_SERVICE: service, XPC_SERVICE_NAME: job }, home },
		);

	it("releases the job when launchd terminates the daemon before launchctl returns", async () => {
		const launchctl = installFakeLaunchctl(home, { current: 0, terminatesCaller: "current" });
		const survive = (): void => {};
		process.on("SIGTERM", survive);
		const listeners = process.listenerCount("SIGTERM");
		try {
			register("launchd");
			await requestDaemonLifecycle("stop", "test");
			expect(existsSync(plist)).toBe(false);
			expect(actions).toEqual(["stop"]);
			expect(process.listenerCount("SIGTERM")).toBe(listeners);
		} finally {
			process.removeListener("SIGTERM", survive);
			launchctl.restore();
		}
	});

	it("does not take a signal during the other unload for an answer about its own job", async () => {
		writeFileSync(launchdDaemonLegacyPlistPath(home), `<key>SIGNET_PATH</key><string>${agentsDir}</string>`);
		const launchctl = installFakeLaunchctl(home, { current: 5, terminatesCaller: "legacy" });
		const survive = (): void => {};
		process.on("SIGTERM", survive);
		try {
			register("launchd");
			await expect(requestDaemonLifecycle("stop", "test")).rejects.toThrow("Boot-out failed: 5");
			expect(existsSync(plist)).toBe(true);
			expect(actions).toEqual([]);
		} finally {
			process.removeListener("SIGTERM", survive);
			launchctl.restore();
		}
	});

	it("unloads the job it runs in last, so a refusal for the other one leaves both", async () => {
		const legacy = launchdDaemonLegacyPlistPath(home);
		writeFileSync(legacy, `<key>SIGNET_PATH</key><string>${agentsDir}</string>`);
		const launchctl = installFakeLaunchctl(home, { current: 5, legacy: 0 });
		try {
			register("launchd", LAUNCHD_DAEMON_LABEL);
			await expect(requestDaemonLifecycle("stop", "test")).rejects.toThrow("Boot-out failed: 5");
			expect(existsSync(legacy)).toBe(true);
			expect(existsSync(plist)).toBe(true);
			expect(actions).toEqual([]);
		} finally {
			launchctl.restore();
		}
	});

	it("stops once for overlapping requests, refuses a restart meanwhile, and can retry after a refusal", async () => {
		const refusing = installFakeLaunchctl(home, { current: 5 });
		try {
			register("launchd");
			await expect(requestDaemonLifecycle("stop", "refused")).rejects.toThrow("Boot-out failed: 5");
		} finally {
			refusing.restore();
		}
		const launchctl = installFakeLaunchctl(home, { current: 0 });
		const before = launchctl.calls().length;
		try {
			const stops = [requestDaemonLifecycle("stop", "one"), requestDaemonLifecycle("stop", "two")];
			await expect(requestDaemonLifecycle("restart", "test")).rejects.toThrow("is stopping");
			await Promise.all(stops);
			expect(actions).toEqual(["stop"]);
			expect(launchctl.calls().length - before).toBe(1);
		} finally {
			launchctl.restore();
		}
	});

	it("leaves launchd alone for a restart and when launchd does not manage the daemon", async () => {
		const launchctl = installFakeLaunchctl(home, { current: 0 });
		try {
			register("launchd");
			await requestDaemonLifecycle("restart", "test");
			register(undefined);
			await requestDaemonLifecycle("stop", "test");
			expect(launchctl.calls()).toEqual([]);
			expect(existsSync(plist)).toBe(true);
			expect(actions).toEqual(["restart", "stop"]);
		} finally {
			launchctl.restore();
		}
	});
});
