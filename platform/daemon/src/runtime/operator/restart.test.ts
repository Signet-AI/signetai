import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "../../auth/principal";
import { registerDaemonLifecycle, requestDaemonLifecycle } from "../shutdown/lifecycle";

const files = { ...(await import("node:fs/promises")) };
const administration = { ...(await import("../../auth/organization-admin")) };
const jobs = { ...(await import("./jobs")) };

const settled: string[] = [];
let authorize: () => Promise<void> = async () => {};

mock.module("node:fs/promises", () => ({
	...files,
	readFile: async (...args: Parameters<typeof files.readFile>) =>
		args[0] === "/proc/self/cgroup" ? "0::/user.slice/signet-test.service\n" : files.readFile(...args),
}));
mock.module("../../auth/organization-admin", () => ({
	...administration,
	beginSupervisedRestart: async () => "job-1",
	settleSupervisedRestart: async (_job: string, status: string) => void settled.push(status),
}));
mock.module("./jobs", () => ({
	...jobs,
	operatorActor: () => ({}),
	operatorRequest: () => authorize(),
}));
const { initializeOperatorRestart, restartOrganization } = await import("./restart");

afterAll(() => {
	mock.module("node:fs/promises", () => files);
	mock.module("../../auth/organization-admin", () => administration);
	mock.module("./jobs", () => jobs);
});

const administrator: Principal = {
	kind: "user",
	userId: "user-1",
	role: "admin",
	permissions: new Set(["admin"]),
	compliance: false,
	groupIds: [],
	credential: { kind: "session", id: "session-1" },
	sessionId: "session-1",
	deviceId: null,
	harness: null,
	boundAgentId: null,
	allowedProjects: null,
};

describe.skipIf(process.platform !== "linux")("organization restart admission (#2639)", () => {
	const path = process.env.PATH;
	let root: string;
	let stops: number;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "signet-operator-restart-"));
		settled.length = 0;
		stops = 0;
		authorize = async () => {};
		process.env.PATH = `${root}:${path}`;
		manager("true");
		registerDaemonLifecycle({
			agentsDir: root,
			env: {},
			planRestart: () => ({
				mode: "service-manager",
				command: ["/bin/sh", "-c", "echo signet-start-check:null"],
				env: { ...process.env },
			}),
			run: () => {
				stops += 1;
			},
		});
		await initializeOperatorRestart(root, () => {});
	});

	afterEach(() => {
		process.env.PATH = path;
		rmSync(root, { recursive: true, force: true });
	});

	const manager = (end: string): void => {
		const script = `#!/bin/sh
case "$*" in
*show*) printf 'MainPID=%s\\nControlGroup=/user.slice/signet-test.service\\nActiveState=active\\n' "$PPID" ;;
*) echo "$*" >> ${root}/requests; exec ${end} ;;
esac
`;
		writeFileSync(join(root, "systemctl"), script);
		chmodSync(join(root, "systemctl"), 0o755);
	};
	const requests = (): string => {
		try {
			return readFileSync(join(root, "requests"), "utf8");
		} catch {
			return "";
		}
	};
	const until = async (check: () => boolean | Promise<boolean>): Promise<void> => {
		for (const deadline = Date.now() + 10_000; !(await check()); await Bun.sleep(20))
			if (Date.now() > deadline) throw new Error("not observed");
	};
	const restartWithExpiry = async (ms: number, holdMs = 300_000): Promise<void> => {
		const schedule = globalThis.setTimeout;
		const timers = spyOn(globalThis, "setTimeout").mockImplementation(
			Object.assign(
				(run: () => void, delay?: number) => schedule(run, delay === 30_000 ? ms : delay === 300_000 ? holdMs : delay),
				schedule,
			),
		);
		try {
			await restartOrganization(administrator);
		} finally {
			timers.mockRestore();
		}
	};
	const stopIsAdmitted = async (): Promise<boolean> => {
		try {
			await requestDaemonLifecycle("stop", "test");
			return true;
		} catch {
			return false;
		}
	};

	it("keeps the gate closed after the manager accepted the restart, and settles the job once", async () => {
		await restartWithExpiry(1_500);
		await until(() => settled.includes("incomplete"));
		await Bun.sleep(100);
		expect(requests()).toBe("--user --no-block restart signet-test.service\n");
		expect(settled).toEqual(["running", "incomplete"]);
		expect(await stopIsAdmitted()).toBe(false);
		expect(stops).toBe(0);
	});

	for (const outcome of ["accepts the restart but never carries it out", "does not answer in time"]) {
		it(`opens the gate after the hold when the manager ${outcome}`, async () => {
			if (outcome === "does not answer in time") manager("sleep 30");
			await restartWithExpiry(500, 4_000);
			await until(() => requests() !== "");
			expect(await stopIsAdmitted()).toBe(false);
			await until(stopIsAdmitted);
		}, 20_000);
	}

	it("opens the gate when the manager refuses the restart", async () => {
		manager("false");
		await restartWithExpiry(30_000);
		await until(stopIsAdmitted);
		expect(settled).toEqual(["running", "incomplete"]);
	});

	it("does not dispatch a restart that expired before it started", async () => {
		let release = (): void => {};
		authorize = async () => {
			authorize = () => new Promise((resolve) => (release = resolve));
		};
		await restartWithExpiry(500);
		await until(() => settled.includes("incomplete"));
		expect(await stopIsAdmitted()).toBe(false);
		release();
		await until(stopIsAdmitted);
		expect(requests()).toBe("");
		expect(settled.filter((status) => status === "incomplete")).toHaveLength(1);
	});
});
