import { describe, expect, it } from "bun:test";
import { awaitReplacedDaemon, planDaemonLifecycle, REPLACED_DAEMON_PID_ENV } from "./lifecycle";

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
