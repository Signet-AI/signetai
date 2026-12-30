import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LAUNCHD_DAEMON_LABEL, launchdDaemonLegacyPlistPath, launchdDaemonPlistPath } from "@signet/core";
import { isTransientDaemonUnit } from "../service/systemd";
import { installFakeLaunchctl } from "../../../../../tests/support/fake-launchctl";
import {
	awaitReplacedDaemon,
	type DaemonRestartPlan,
	planDaemonRestart,
	registerDaemonLifecycle,
	releaseDaemonRestart,
	REPLACED_DAEMON_PID_ENV,
	requestDaemonLifecycle,
	isPidAlive,
	launchReplacementDaemon,
} from "./lifecycle";

const nextDaemon = (answer: unknown): DaemonRestartPlan["command"] => [
	process.execPath,
	"-e",
	answer === undefined
		? "process.exit(1)"
		: `console.log("signet-start-check:" + ${JSON.stringify(JSON.stringify(answer))})`,
];

const input = {
	env: {},
	execPath: "/app/bun",
	installedExecutable: null,
	script: "/app/daemon.js",
	pid: 42,
	overrides: { SIGNET_PORT: "4000" },
	supervised: false,
	transientUnit: false,
};

describe("daemon restart plan (#1797)", () => {
	it("hands restart to launchd when it owns the process", () => {
		const plan = planDaemonRestart({
			...input,
			env: { SIGNET_DAEMON_SERVICE: "launchd" },
			installedExecutable: "/new",
		});
		expect(plan).toMatchObject({ mode: "service-manager", command: ["/app/bun", "/app/daemon.js"] });
	});

	it("spawns a replacement that waits for this pid before taking the lock", async () => {
		const plan = planDaemonRestart({ ...input, env: { SIGNET_PORT: "1", SIGNET_VERSION: "1.0.0" } });
		expect(plan.mode).toBe("replacement");
		expect(plan.unit).toBeUndefined();
		expect(plan.env[REPLACED_DAEMON_PID_ENV]).toBe("42");
		expect(plan.env.SIGNET_PORT).toBe("4000");
		expect(plan.env).not.toHaveProperty("SIGNET_VERSION");
		let alive = 3;
		const slept: number[] = [];
		const env: NodeJS.ProcessEnv = { ...plan.env };
		await awaitReplacedDaemon(
			env,
			() => alive-- > 0,
			async (ms) => {
				slept.push(ms);
			},
		);
		expect(slept).toHaveLength(3);
		expect(env).not.toHaveProperty(REPLACED_DAEMON_PID_ENV);
	});

	it("goes on to the instance lock when the replaced pid still belongs to a live process", async () => {
		const waits: number[] = [];
		const env = { [REPLACED_DAEMON_PID_ENV]: String(process.pid) };
		const refusal = await awaitReplacedDaemon(env, isPidAlive, async (ms) => void waits.push(ms), 300);
		expect(waits).toEqual([100, 100, 100]);
		expect(refusal).toBeUndefined();
	});

	it("starts the installed executable in its own unit when the daemon runs in a transient one (#2567)", () => {
		const plan = planDaemonRestart({
			...input,
			env: {
				HOME: "/home/user",
				SIGNET_BIND: "0.0.0.0",
				SIGNET_DAEMON_RUNTIME: "compiled",
				SIGNET_DAEMON_UNIT: "signet-daemon-7",
				SIGNET_VERSION: "1.0.0",
				API_KEY: "kept out of the unit",
			},
			installedExecutable: "/new/signet",
			transientUnit: true,
		});
		expect(plan.command).toEqual(["/new/signet", "/app/daemon.js"]);
		expect(plan.unit).toEqual({
			name: "signet-daemon-42",
			environment: {
				HOME: "/home/user",
				SIGNET_BIND: "0.0.0.0",
				SIGNET_DAEMON_RUNTIME: "compiled",
				BUN_INSPECT: "",
				SIGNET_PORT: "4000",
				SIGNET_DAEMON_ENTRYPOINT: "1",
				[REPLACED_DAEMON_PID_ENV]: "42",
				SIGNET_DAEMON_UNIT: "signet-daemon-42",
			},
		});
	});

	it("keeps Bun for a JavaScript daemon after an update", () => {
		const env = { SIGNET_DAEMON_RUNTIME: "bun-js", NODE_PATH: "/app/vendor" };
		const plan = planDaemonRestart({ ...input, env, installedExecutable: "/new/signet", transientUnit: true });
		expect(plan.command).toEqual(["/app/bun", "/app/daemon.js"]);
		expect(plan.unit?.environment.NODE_PATH).toBe("/app/vendor");
	});

	it.skipIf(process.platform === "win32")("reports a failed unit without the settings it carries", async () => {
		const bin = mkdtempSync(join(tmpdir(), "signet-systemd-run-"));
		const path = process.env.PATH;
		writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\necho 'Job failed. See status.' >&2\nexit 1\n", { mode: 0o755 });
		process.env.PATH = `${bin}:${path}`;
		try {
			const env = { SIGNET_DOWNLOAD_BASE: "https://user:secret@mirror" };
			const launch = launchReplacementDaemon(planDaemonRestart({ ...input, env, transientUnit: true }), "/unused.log");
			const message = await launch.catch((error: Error) => error.message);
			expect(message).toContain("left alone, because systemd could not start a new one. Job failed. See status.");
			expect(message).not.toContain("secret");
		} finally {
			process.env.PATH = path;
			rmSync(bin, { recursive: true, force: true });
		}
	});

	it("tells its own transient units from other services", () => {
		const service = { name: "signet-daemon-42.service", cgroup: "/user.slice/x", user: true };
		expect(isTransientDaemonUnit(service)).toBe(true);
		expect(isTransientDaemonUnit({ ...service, name: "signet-daemon-prod.service" })).toBe(false);
		expect(isTransientDaemonUnit({ ...service, user: false })).toBe(false);
		expect(isTransientDaemonUnit(null)).toBe(false);
	});
});

describe("daemon restart admission (#2639)", () => {
	let ran: string[];
	let command: DaemonRestartPlan["command"];
	let launchError: Error | null;

	beforeEach(() => {
		ran = [];
		command = nextDaemon(null);
		launchError = null;
		registerDaemonLifecycle({
			agentsDir: "/unused",
			env: {},
			planRestart: () => ({ mode: "replacement", command, env: { ...process.env } }),
			run: async (plan, reason) => {
				if (launchError) throw launchError;
				ran.push(`${plan.mode}:${reason}`);
			},
		});
	});

	it("refuses with the reason when the next daemon cannot start, and admits a later request", async () => {
		command = nextDaemon("agent.yaml: invalid YAML syntax");
		await expect(requestDaemonLifecycle("restart", "test")).rejects.toThrow("agent.yaml: invalid YAML syntax");
		expect(ran).toEqual([]);
		command = nextDaemon(null);
		await requestDaemonLifecycle("restart", "test");
		expect(ran).toEqual(["replacement:test"]);
	});

	it("refuses when the next executable cannot be run", async () => {
		command = ["/nonexistent/signet"];
		await expect(requestDaemonLifecycle("restart", "test")).rejects.toThrow("/nonexistent/signet");
		expect(ran).toEqual([]);
	});

	it("restarts into an executable that does not know the check", async () => {
		command = nextDaemon(undefined);
		await requestDaemonLifecycle("restart", "test");
		expect(ran).toEqual(["replacement:test"]);
	});

	it("joins overlapping restarts and refuses a stop once the restart is accepted", async () => {
		const first = requestDaemonLifecycle("restart", "one");
		const second = requestDaemonLifecycle("restart", "two");
		expect(await second).toEqual(await first);
		expect(ran).toEqual(["replacement:one"]);
		await expect(requestDaemonLifecycle("stop", "test")).rejects.toThrow("is restarting");
		releaseDaemonRestart();
		await requestDaemonLifecycle("stop", "test");
		expect(ran).toEqual(["replacement:one", "stop:test"]);
	});

	it("lets a stop win while the next daemon is checked", async () => {
		const restart = requestDaemonLifecycle("restart", "test");
		await requestDaemonLifecycle("stop", "test");
		await expect(restart).rejects.toThrow("is stopping");
		expect(ran).toEqual(["stop:test"]);
	});

	it("can stop or restart after a replacement failed to launch", async () => {
		launchError = new Error("launch failed");
		await expect(requestDaemonLifecycle("restart", "test")).rejects.toThrow("launch failed");
		launchError = null;
		await requestDaemonLifecycle("restart", "again");
		expect(ran).toEqual(["replacement:again"]);
		releaseDaemonRestart();
		launchError = new Error("launch failed");
		await expect(requestDaemonLifecycle("restart", "test")).rejects.toThrow("launch failed");
		launchError = null;
		await requestDaemonLifecycle("stop", "test");
		expect(ran).toEqual(["replacement:again", "stop:test"]);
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
		registerDaemonLifecycle({
			agentsDir,
			env: { SIGNET_DAEMON_SERVICE: service, XPC_SERVICE_NAME: job },
			home,
			planRestart: () => ({ mode: "service-manager", command: nextDaemon(null), env: { ...process.env } }),
			run: ({ mode }) => {
				actions.push(mode === "stop" ? "stop" : "restart");
			},
		});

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
