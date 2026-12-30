import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import EventEmitter from "node:events";
import { join, resolve } from "node:path";
import { daemonOutputLogs } from "@signet/core";
mock.module("electron", () => ({
	default: {
		app: { getPath: (_name: string) => "/tmp/signet-test-userdata", isPackaged: false },
	},
	app: { getPath: (_name: string) => "/tmp/signet-test-userdata", isPackaged: false },
}));
const testRuntimePaths = {
	bunPath: () => "/usr/local/bin/bun",
	daemonEntry: () => "/tmp/signet-test-daemon/dist/daemon.js",
	daemonRoot: () => "/tmp/signet-test-daemon",
};
const { DaemonManager } = await import("./daemon-manager.js");

function makeDaemonManager(workspacePath: string): InstanceType<typeof DaemonManager> {
	return new DaemonManager({ workspacePath, runtimePaths: testRuntimePaths });
}
function existsExceptLayoutFile(path: unknown): boolean {
	return !String(path).endsWith("workspace-layout.json");
}
function makeFakeChild(): ChildProcess {
	const emitter = new EventEmitter() as unknown as ChildProcess;
	(emitter as unknown as Record<string, unknown>).exitCode = null;
	(emitter as unknown as Record<string, unknown>).signalCode = null;
	(emitter as unknown as Record<string, unknown>).pid = 99999;
	(emitter as unknown as Record<string, unknown>).kill = (_signal?: string) => true;
	return emitter;
}
const HEALTHY_PAYLOAD = {
	version: "1.0.0-test",
	pid: 42,
	uptime: 100,
	runtime: "bun-js",
	agentsDir: "/tmp/signet-workspace",
};
function healthyFetchResponse(): Response {
	return {
		ok: true,
		json: () => Promise.resolve(HEALTHY_PAYLOAD),
	} as unknown as Response;
}

describe("DaemonManager dual-mode regressions (#606 / PR #615)", () => {
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		mock.restore();
	});
	test("spawnBundled passes synchronous fd, not lazy WriteStream (regression for #606 fd race)", async () => {
		let spawned = false;
		globalThis.fetch = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
			if (!spawned) throw new Error("ECONNREFUSED");
			return healthyFetchResponse();
		};
		const fs = await import("node:fs");
		const STDOUT_FD = 17;
		const STDERR_FD = 18;
		let openSyncCallCount = 0;
		const openedPaths: string[] = [];
		const openSyncSpy = spyOn(fs, "openSync").mockImplementation(
			(path: fs.PathLike | number, _flags: fs.OpenMode): number => {
				openSyncCallCount += 1;
				openedPaths.push(String(path));
				return openSyncCallCount === 1 ? STDOUT_FD : STDERR_FD;
			},
		);
		spyOn(fs, "existsSync").mockImplementation(existsExceptLayoutFile);
		spyOn(fs, "mkdirSync").mockReturnValue(undefined);
		const cp = await import("node:child_process");
		const fakeChild = makeFakeChild();
		const spawnSpy = spyOn(cp, "spawn").mockImplementation(() => {
			spawned = true;
			return fakeChild;
		});
		const manager = makeDaemonManager("/tmp/signet-workspace");
		await manager.ensureStarted();
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(spawnSpy.mock.calls[0][0]).toBe("/usr/local/bin/bun");

		const spawnOpts = spawnSpy.mock.calls[0][2] as { stdio: unknown[] };
		const stdioArg = spawnOpts.stdio;
		expect(stdioArg[0]).toBe("ignore");
		expect(typeof stdioArg[1]).toBe("number");
		expect(typeof stdioArg[2]).toBe("number");
		expect(stdioArg[1]).toBe(STDOUT_FD);
		expect(stdioArg[2]).toBe(STDERR_FD);
		expect(openSyncSpy).toHaveBeenCalledTimes(2);
		expect(openedPaths).toEqual([
			join(resolve("/tmp/signet-workspace"), ".daemon", "logs", "daemon.out.log"),
			join(resolve("/tmp/signet-workspace"), ".daemon", "logs", "daemon.err.log"),
		]);

		openSyncSpy.mockRestore();
	});
	test("spawnBundled writes daemon logs under runtime/ on a v2 workspace", async () => {
		let spawned = false;
		globalThis.fetch = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
			if (!spawned) throw new Error("ECONNREFUSED");
			return healthyFetchResponse();
		};
		const fs = await import("node:fs");
		const realReadFileSync = fs.readFileSync;
		const openedPaths: string[] = [];
		const madeDirs: string[] = [];
		spyOn(fs, "openSync").mockImplementation((path: fs.PathLike | number): number => {
			openedPaths.push(String(path));
			return 17;
		});
		spyOn(fs, "existsSync").mockReturnValue(true);
		spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) =>
			String(path).endsWith("workspace-layout.json")
				? '{"version":2}\n'
				: realReadFileSync(path, options as BufferEncoding)) as typeof fs.readFileSync);
		spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike) => {
			madeDirs.push(String(path));
			return undefined;
		}) as typeof fs.mkdirSync);
		const cp = await import("node:child_process");
		spyOn(cp, "spawn").mockImplementation(() => {
			spawned = true;
			return makeFakeChild();
		});
		const manager = makeDaemonManager("/tmp/signet-workspace");
		await manager.ensureStarted();

		const runtimeLogs = join(resolve("/tmp/signet-workspace"), "runtime", "logs");
		expect(madeDirs).toContain(runtimeLogs);
		expect(openedPaths).toEqual([join(runtimeLogs, "daemon.out.log"), join(runtimeLogs, "daemon.err.log")]);
	});
	test("spawnBundled opens its logs outside the workspace on Windows (#2173)", async () => {
		let spawned = false;
		globalThis.fetch = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
			if (!spawned) throw new Error("ECONNREFUSED");
			return healthyFetchResponse();
		};
		const fs = await import("node:fs");
		const openedPaths: string[] = [];
		spyOn(fs, "openSync").mockImplementation((path: fs.PathLike | number): number => {
			openedPaths.push(String(path));
			return 17;
		});
		spyOn(fs, "existsSync").mockImplementation(existsExceptLayoutFile);
		spyOn(fs, "mkdirSync").mockReturnValue(undefined);
		const cp = await import("node:child_process");
		spyOn(cp, "spawn").mockImplementation(() => {
			spawned = true;
			return makeFakeChild();
		});
		const platform = process.platform;
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			await makeDaemonManager("/tmp/signet-workspace").ensureStarted();
			const { desktopOut, desktopErr } = daemonOutputLogs(resolve("/tmp/signet-workspace"), "win32");
			expect(openedPaths).toEqual([desktopOut, desktopErr]);
			expect(openedPaths.some((path) => path.startsWith(resolve("/tmp/signet-workspace")))).toBe(false);
		} finally {
			Object.defineProperty(process, "platform", { value: platform });
		}
	});
	test("ensureStarted attaches when daemon healthy at :3850 (regression for #606 update-drift loop)", async () => {
		globalThis.fetch = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
			healthyFetchResponse();

		const cp = await import("node:child_process");
		const spawnSpy = spyOn(cp, "spawn");
		const manager = makeDaemonManager("/tmp/signet-workspace");
		const status = await manager.ensureStarted();
		expect(spawnSpy).not.toHaveBeenCalled();
		expect(status.mode).toBe("attached");
		expect(manager.daemonMode).toBe("attached");
		expect(status.runtime).toBe("bun-js");
	});
	test("ensureStarted attaches to a migrating daemon without spawning and waits for readiness", async () => {
		const migrating = {
			status: "migrating",
			pid: 42,
			agentsDir: "/tmp/signet-workspace",
			db: false,
			dbOwner: { migration: { version: 191, name: "hook-finalization", completedOperations: 0 } },
		};
		let readinessChecks = 0;
		globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
			const path = new URL(String(input)).pathname;
			if (path === "/health") {
				readinessChecks += 1;
				if (readinessChecks > 3) return Response.json({ ...HEALTHY_PAYLOAD, status: "healthy", db: true });
				return Response.json(migrating, { status: 503 });
			}
			migrating.dbOwner.migration.completedOperations += 1;
			return Response.json(migrating);
		};
		const cp = await import("node:child_process");
		const spawnSpy = spyOn(cp, "spawn");
		const manager = makeDaemonManager("/tmp/signet-workspace");
		expect(await manager.status()).toMatchObject({ running: true, ready: false, phase: "migrating" });
		const phases: string[] = [];
		const status = await manager.ensureStarted({ onPhase: (state) => phases.push(state.phase) });
		expect(spawnSpy).not.toHaveBeenCalled();
		expect(phases).toContain("migrating");
		expect(status).toMatchObject({ running: true, ready: true, phase: "ready", mode: "attached", owned: false });
	});

	test("ensureStarted spawns bundled when probe fails", async () => {
		let spawned = false;
		globalThis.fetch = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
			if (!spawned) throw new Error("ECONNREFUSED");
			return healthyFetchResponse();
		};

		const fs = await import("node:fs");
		spyOn(fs, "openSync").mockImplementation((_path: fs.PathLike | number, _flags: fs.OpenMode): number => 99);
		spyOn(fs, "existsSync").mockImplementation(existsExceptLayoutFile);
		spyOn(fs, "mkdirSync").mockReturnValue(undefined);

		const cp = await import("node:child_process");
		const fakeChild = makeFakeChild();
		const spawnSpy = spyOn(cp, "spawn").mockImplementation(() => {
			spawned = true;
			return fakeChild;
		});
		const manager = makeDaemonManager("/tmp/signet-workspace");
		const status = await manager.ensureStarted();
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(status.mode).toBe("bundled");
		expect(manager.daemonMode).toBe("bundled");
		expect(await manager.ensureStarted()).toMatchObject({ owned: true, mode: "bundled" });
		expect(spawnSpy).toHaveBeenCalledTimes(1);
	});

	test("ENOENT from bundled runtime produces actionable startup state instead of an unhandled error", async () => {
		globalThis.fetch = async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
			throw new Error("ECONNREFUSED");
		};

		const fs = await import("node:fs");
		spyOn(fs, "openSync").mockImplementation((_path: fs.PathLike | number, _flags: fs.OpenMode): number => 99);
		spyOn(fs, "existsSync").mockImplementation(existsExceptLayoutFile);
		spyOn(fs, "mkdirSync").mockReturnValue(undefined);

		const cp = await import("node:child_process");
		const fakeChild = makeFakeChild();
		const spawnSpy = spyOn(cp, "spawn").mockImplementation(() => {
			queueMicrotask(() => {
				const error = Object.assign(new Error("spawn /missing/bun ENOENT"), { code: "ENOENT" });
				fakeChild.emit("error", error);
			});
			return fakeChild;
		});

		const manager = makeDaemonManager("/tmp/signet-workspace");
		await expect(manager.ensureStarted()).rejects.toThrow("Reinstall the desktop app or install Bun");

		const status = await manager.status();
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(status.running).toBe(false);
		expect(status.mode).toBe("none");
		expect(status.startupErrorCode).toBe("bundled-runtime-enoent");
		expect(status.startupError).toContain("Reinstall the desktop app or install Bun");
	});
});
