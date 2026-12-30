import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolveWorkspaceLayout } from "@signet/core";
import { open, LATEST_SCHEMA_VERSION } from "@signet/core-binding";
import { Command } from "commander";
import { withRuntime } from "../commands/shared.js";
import { checkDaemonLaunch, resolveDaemonLaunchSpec } from "../lib/daemon-launch-spec.js";
import * as runtime from "../lib/runtime.js";
import { reserveClosedPort } from "../../../../tests/support/reserve-port";
import {
	doRestart,
	doStart,
	doStop,
	doPause,
	launchDashboard,
	migrateSchema,
	requestPipelinePauseApi,
	showLogs,
	summarizePipelineToggle,
} from "./daemon.js";

describe("requestPipelinePauseApi", () => {
	it("uses the live daemon pause endpoint when available", async () => {
		const result = await requestPipelinePauseApi(3850, true, async (input, init) => {
			expect(String(input)).toBe("http://127.0.0.1:3850/api/pipeline/pause");
			expect(init?.method).toBe("POST");
			return new Response(
				JSON.stringify({
					success: true,
					changed: true,
					paused: true,
					file: "/tmp/agent.yaml",
					mode: "paused",
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});

		expect(result).toEqual({
			kind: "ok",
			data: {
				success: true,
				changed: true,
				paused: true,
				file: "/tmp/agent.yaml",
				mode: "paused",
			},
		});
	});

	it("falls back when the live endpoint is unavailable", async () => {
		const result = await requestPipelinePauseApi(3850, false, async () => {
			return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
		});

		expect(result).toEqual({ kind: "fallback" });
	});

	it("surfaces daemon API errors instead of silently falling back", async () => {
		await expect(
			requestPipelinePauseApi(3850, true, async () => {
				return new Response(JSON.stringify({ error: "Pipeline transition already in progress" }), {
					status: 409,
					headers: { "Content-Type": "application/json" },
				});
			}),
		).rejects.toThrow("Pipeline transition already in progress");
	});
});

describe("summarizePipelineToggle", () => {
	it("reports resume as still disabled when the pause flag clears under disabled mode", () => {
		expect(summarizePipelineToggle(false, "disabled", true)).toEqual({
			title: "Pipeline pause cleared, still disabled",
			detail:
				"  Pause flag cleared, but the pipeline is still disabled in config. Enable it before extraction can run.",
		});
	});
});

describe("daemon start workspace setup", () => {
	for (const action of [doStart, doRestart]) {
		it(`${action.name} runs setup instead of starting the daemon when the workspace is unconfigured`, async () => {
			let daemonStarts = 0;
			let setups = 0;
			const deps = makeDeps({
				setupUnconfiguredWorkspace: async (agentsDir) => {
					setups += 1;
					expect(agentsDir).toBe("/tmp/.agents");
					return true;
				},
				startDaemon: async () => {
					daemonStarts += 1;
					return true;
				},
			});

			await action({}, deps);

			expect(setups).toBe(1);
			expect(daemonStarts).toBe(0);
		});
	}
	it("runs setup instead of launching the dashboard when the workspace is unconfigured", async () => {
		let daemonStarts = 0;
		let statusReads = 0;
		let setups = 0;
		const deps = makeDeps({
			setupUnconfiguredWorkspace: async () => {
				setups += 1;
				return true;
			},
			getDaemonStatus: async () => {
				statusReads += 1;
				return {
					running: false,
					pid: null,
					uptime: null,
					version: null,
					host: null,
					bindHost: null,
					networkMode: null,
				};
			},
			startDaemon: async () => {
				daemonStarts += 1;
				return true;
			},
		});

		await launchDashboard({}, deps);

		expect(setups).toBe(1);
		expect(statusReads).toBe(0);
		expect(daemonStarts).toBe(0);
	});
});

type DashboardTarget = ReturnType<Parameters<typeof launchDashboard>[1]["daemonTarget"]>;

function dashboardTarget(overrides?: Partial<DashboardTarget>): DashboardTarget {
	return {
		url: "http://127.0.0.1:3850",
		localWorkspace: true,
		hasCredential: false,
		fetchDaemonResult: async () => ({ ok: false, reason: "offline" }),
		...overrides,
	};
}

const daemonStopped = { status: "stopped", loginItemRemoved: false } as const;

function makeDeps(overrides?: Partial<Parameters<typeof doRestart>[1]>): Parameters<typeof doRestart>[1] {
	return {
		daemonTarget: () => dashboardTarget(),
		agentsDir: "/tmp/.agents",
		defaultPort: 3850,
		extractPathOption: () => null,
		getDaemonStatus: async () => ({
			running: true,
			pid: 42,
			uptime: 1,
			version: "0.77.1",
			host: "127.0.0.1",
			bindHost: "0.0.0.0",
			networkMode: "local",
			extraction: null,
		}),
		hasDaemonProcess: async () => false,
		isDaemonRunning: async () => false,
		normalizeAgentPath: (pathValue) => pathValue,
		signetLogo: () => "",
		sleep: async () => {},
		startDaemon: async () => true,
		stopDaemon: async () => daemonStopped,
		resolveDaemonLaunchSpec: ({ runtime = "compiled", daemonPath = "/usr/bin/signet-daemon" }) => ({
			runtime,
			runtimeRequested: false,
			daemonPath,
			command: [daemonPath],
			port: 3850,
		}),
		checkDaemonLaunch: async () => null,
		...overrides,
	};
}

describe("daemon launch spec is validated before stopping (#2517)", () => {
	for (const action of [doStart, doRestart]) {
		it(`${action.name} leaves the running daemon alone when the new launch cannot resolve`, async () => {
			const calls: string[] = [];
			const exit = spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`exit ${String(code)}`);
			});
			const deps = makeDeps({
				isDaemonRunning: async () => true,
				hasDaemonProcess: async () => true,
				stopDaemon: async () => {
					calls.push("stop");
					return daemonStopped;
				},
				resolveDaemonLaunchSpec: () => {
					throw new Error("Bun JavaScript daemon bundle not found.");
				},
			});
			try {
				await expect(action({ runtime: "bun-js" }, deps)).rejects.toThrow("exit 1");
				expect(calls).toEqual([]);
			} finally {
				exit.mockRestore();
			}
		});
	}
});

describe("the next daemon is checked before the running one is stopped (#2639)", () => {
	const reason = "agent.yaml: invalid YAML syntax";
	for (const { name, action, options } of [
		{ name: "restart", action: doRestart, options: {} },
		{ name: "restart into another runtime", action: doRestart, options: { runtime: "bun-js" } },
		{ name: "start with another runtime", action: doStart, options: { runtime: "bun-js" } },
	]) {
		it(`${name} is refused with the reason and leaves the running daemon alone`, async () => {
			const calls: string[] = [];
			const exit = spyOn(process, "exit").mockImplementation((code) => {
				throw new Error(`exit ${String(code)}`);
			});
			const errors = spyOn(console, "error").mockImplementation(() => {});
			const deps = makeDeps({
				isDaemonRunning: async () => true,
				checkDaemonLaunch: async (agentsDir, spec) => {
					calls.push(`check ${agentsDir} ${spec.runtime}`);
					return reason;
				},
				stopDaemon: async () => {
					calls.push("stop");
					return daemonStopped;
				},
				startDaemon: async () => {
					calls.push("start");
					return true;
				},
			});
			try {
				await expect(action(options, deps)).rejects.toThrow("exit 1");
				expect(calls).toEqual([`check /tmp/.agents ${options.runtime ?? "compiled"}`]);
				expect(errors.mock.calls.flat().join(" ")).toContain(reason);
			} finally {
				exit.mockRestore();
				errors.mockRestore();
			}
		});
	}

	it("asks the executable that is launched next, and accepts one that does not know the check", async () => {
		const spec = makeDeps().resolveDaemonLaunchSpec({});
		const launch = (code: string) =>
			checkDaemonLaunch("/tmp/.agents", { ...spec, command: [process.execPath, "-e", code] });
		const answer = `"signet-start-check:" + JSON.stringify(process.env.SIGNET_PATH + " is invalid")`;
		expect(await launch(`console.log(${answer})`)).toContain("could not start: /tmp/.agents is invalid");
		const cache = `console.log("signet-start-check:" + JSON.stringify(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH))`;
		expect(await launch(cache)).toEndWith("could not start: 0");
		expect(await launch(`console.log("signet-start-check:null")`)).toBeNull();
		expect(await launch(`console.error("unknown runtime"); process.exit(1)`)).toBeNull();
	});
});

describe("daemon launch command is resolved before stopping", () => {
	it("leaves the running daemon alone when a complete bundle has no Bun to run it", async () => {
		const bundle = mkdtempSync(join(tmpdir(), "signet-no-bun-"));
		const files = [
			"daemon.js",
			...runtime.DAEMON_JS_WORKER_FILES,
			"dashboard/index.html",
			"skills/README.md",
			"vendor/tiktoken_bg.wasm",
			"vendor/node_modules/@firecrawl/anydoc/package.json",
		];
		for (const file of files) {
			mkdirSync(dirname(join(bundle, file)), { recursive: true });
			writeFileSync(join(bundle, file), "{}");
		}
		const calls: string[] = [];
		const execPath = process.execPath;
		const errors = spyOn(console, "error").mockImplementation(() => {});
		const exit = spyOn(process, "exit").mockImplementation((code) => {
			throw new Error(`exit ${String(code)}`);
		});
		const env = { PATH: "", HOME: bundle };
		const deps = makeDeps({
			isDaemonRunning: async () => true,
			hasDaemonProcess: async () => true,
			stopDaemon: async () => {
				calls.push("stop");
				return daemonStopped;
			},
			startDaemon: async () => {
				calls.push("start");
				return false;
			},
			resolveDaemonLaunchSpec: (request) => resolveDaemonLaunchSpec(env, request),
		});
		try {
			process.execPath = "/opt/signet/signet";
			const daemonJsPath = join(bundle, "daemon.js");
			await expect(doRestart({ runtime: "bun-js", daemonJsPath }, deps)).rejects.toThrow("exit 1");
			expect(calls).toEqual([]);
			expect(errors.mock.calls.flat().join(" ")).toContain("bun executable not found");
		} finally {
			process.execPath = execPath;
			exit.mockRestore();
			errors.mockRestore();
			rmSync(bundle, { recursive: true, force: true });
		}
	});
});

describe("pipeline pause without a live pause endpoint", () => {
	const run = async (overrides: Partial<Parameters<typeof doRestart>[1]>) => {
		const agentsDir = mkdtempSync(join(tmpdir(), "signet-pause-fallback-"));
		const file = join(agentsDir, "agent.yaml");
		writeFileSync(file, "configVersion: 10\n");
		const calls: unknown[] = [];
		const fetched = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
		const deps = makeDeps({
			agentsDir,
			isDaemonRunning: async () => true,
			stopDaemon: async () => {
				calls.push("stop");
				return daemonStopped;
			},
			startDaemon: async (...args) => {
				calls.push(args);
				return true;
			},
			...overrides,
		});
		try {
			await doPause({}, deps);
			return { agentsDir, calls, config: readFileSync(file, "utf8"), exitCode: process.exitCode ?? 0 };
		} finally {
			process.exitCode = 0;
			fetched.mockRestore();
			rmSync(agentsDir, { recursive: true, force: true });
		}
	};

	it("starts with the launch spec resolved before the stop", async () => {
		const spec = makeDeps().resolveDaemonLaunchSpec({ daemonPath: "/opt/signet/signet-daemon" });
		const { agentsDir, calls } = await run({ resolveDaemonLaunchSpec: () => spec });
		expect(calls).toEqual(["stop", [agentsDir, spec]]);
	});

	for (const [name, overrides] of [
		[
			"cannot be launched",
			{
				resolveDaemonLaunchSpec: () => {
					throw new Error("Daemon not found");
				},
			},
		],
		["is refused by the start check", { checkDaemonLaunch: async () => "agent.yaml: invalid YAML syntax" }],
	] as const) {
		it(`changes nothing when the replacement ${name}`, async () => {
			const { calls, config, exitCode } = await run(overrides);
			expect(calls).toEqual([]);
			expect(config).toBe("configVersion: 10\n");
			expect(exitCode).toBe(1);
		});
	}

	it("exits with an error when the daemon does not come back or does not stop", async () => {
		expect((await run({ startDaemon: async () => false })).exitCode).toBe(1);
		expect((await run({ stopDaemon: async () => ({ status: "failed", reason: "still running" }) })).exitCode).toBe(1);
		expect((await run({})).exitCode).toBe(0);
	});
});

describe("daemon bundle flag", () => {
	for (const action of [doStart, doRestart]) {
		it(`${action.name} forwards the parsed absolute bundle path after stopping`, async () => {
			const path = resolve("local/daemon.js");
			const inspection = spyOn(runtime, "inspectDaemonJsBundle").mockReturnValue({
				daemonPath: path,
				valid: true,
				missing: [],
			});
			const calls: unknown[] = [];
			const deps = makeDeps({
				isDaemonRunning: async () => true,
				getDaemonStatus: async () => ({ ...(await makeDeps().getDaemonStatus()), runtime: "bun-js" }),
				stopDaemon: async () => {
					calls.push("stop");
					return daemonStopped;
				},
				startDaemon: async (...args) => {
					calls.push(args);
					return true;
				},
			});
			try {
				const command = withRuntime(new Command()).action((options) => action(options, deps));
				await command.parseAsync(["--runtime", "bun-js", "--daemon-js-path", "local/daemon.js"], { from: "user" });
				expect(inspection).toHaveBeenCalledWith(path);
				expect(calls).toEqual([
					"stop",
					[deps.agentsDir, deps.resolveDaemonLaunchSpec({ runtime: "bun-js", daemonPath: path })],
				]);
			} finally {
				inspection.mockRestore();
			}
		});

		it(`${action.name} rejects invalid selections before stopping`, async () => {
			const deps = makeDeps({ isDaemonRunning: async () => true });
			const stop = spyOn(deps, "stopDaemon");
			try {
				await expect(action({ runtime: "compiled", daemonJsPath: "missing.js" }, deps)).rejects.toThrow(
					"requires --runtime bun-js",
				);
				await expect(action({ runtime: "bun-js", daemonJsPath: "" }, deps)).rejects.toThrow("must name");
				await expect(action({ runtime: "bun-js", daemonJsPath: "missing.js" }, deps)).rejects.toThrow("incomplete");
				expect(stop).not.toHaveBeenCalled();
			} finally {
				stop.mockRestore();
			}
		});
	}
});

describe("daemon lifecycle recovery", () => {
	it("passes an explicit runtime to startDaemon", async () => {
		let selected: string | undefined;
		const deps = makeDeps({
			startDaemon: async (_agentsDir, spec) => {
				selected = spec?.runtime;
				return true;
			},
		});

		await doStart({ runtime: "bun-js" }, deps);

		expect(selected).toBe("bun-js");
	});

	it("stops a running daemon before changing its runtime", async () => {
		const calls: string[] = [];
		const deps = makeDeps({
			getDaemonStatus: async () => ({
				running: true,
				pid: 42,
				uptime: 1,
				version: "0.77.1",
				runtime: "compiled",
				host: "127.0.0.1",
				bindHost: "0.0.0.0",
				networkMode: "local",
				extraction: null,
			}),
			isDaemonRunning: async () => true,
			stopDaemon: async () => {
				calls.push("stop");
				return daemonStopped;
			},
			startDaemon: async (_agentsDir, spec) => {
				calls.push(spec?.runtime ?? "default");
				return true;
			},
		});

		await doStart({ runtime: "bun-js" }, deps);

		expect(calls).toEqual(["stop", "bun-js"]);
	});

	it("lets an already-running daemon reconcile its installation owner", async () => {
		let started = false;
		const deps = makeDeps({
			isDaemonRunning: async () => true,
			startDaemon: async () => {
				started = true;
				return true;
			},
		});

		await doStart({}, deps);

		expect(started).toBe(true);
	});

	it("restart stops a stale daemon process even when health checks say stopped", async () => {
		const calls: string[] = [];
		const deps = makeDeps({
			hasDaemonProcess: async () => true,
			startDaemon: async () => {
				calls.push("start");
				return true;
			},
			stopDaemon: async () => {
				calls.push("stop");
				return daemonStopped;
			},
		});

		await doRestart({ sync: false }, deps);

		expect(calls).toEqual(["stop", "start"]);
	});

	for (const localWorkspace of [true, false]) {
		it(`stop passes the --path workspace and a ${localWorkspace ? "default" : "named"} target`, async () => {
			const calls: unknown[] = [];
			const deps = makeDeps({
				extractPathOption: () => "/tmp/workspace-b",
				daemonTarget: () => dashboardTarget({ url: "http://127.0.0.1:4100", localWorkspace }),
				stopDaemon: async (...args) => {
					calls.push(args);
					return daemonStopped;
				},
			});

			await doStop({ path: "/tmp/workspace-b" }, deps);

			expect(calls).toEqual([["/tmp/workspace-b", { url: "http://127.0.0.1:4100", named: !localWorkspace }]]);
		});
	}

	it("stop says when no daemon was running or a login item was removed, and exits 0", async () => {
		const output: string[] = [];
		const log = spyOn(console, "log").mockImplementation((value) => output.push(String(value)));
		const exit = spyOn(process, "exit").mockImplementation((code) => {
			throw new Error(`exit ${String(code)}`);
		});
		try {
			const otherDaemon = { url: "http://127.0.0.1:3850", workspace: "/tmp/other" };
			await doStop({}, makeDeps({ stopDaemon: async () => ({ status: "already-stopped", otherDaemon }) }));
			const unansweredUrl = "http://127.0.0.1:4100";
			await doStop({}, makeDeps({ stopDaemon: async () => ({ status: "already-stopped", unansweredUrl }) }));
			await doStop({}, makeDeps({ stopDaemon: async () => ({ status: "stopped", loginItemRemoved: true }) }));
			expect(output.join("\n")).toContain("Daemon is not running");
			expect(output.join("\n")).toContain("belongs to another workspace (/tmp/other) and keeps running");
			expect(output.join("\n")).toMatch(/No daemon answers at http:\/\/127\.0\.0\.1:4100\. To stop .* add --local/);
			expect(output.join("\n")).toContain("stays stopped until `signet daemon start`");
			expect(exit).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
			exit.mockRestore();
		}
	});

	it("restart runs signet sync when the user accepts the sync prompt", async () => {
		let synced = false;
		const deps = makeDeps({
			isInteractive: () => true,
			confirmRestartSync: async () => true,
			syncTemplates: async () => {
				synced = true;
			},
		});

		await doRestart({}, deps);

		expect(synced).toBe(true);
	});

	it("restart sync uses the resolved restart path", async () => {
		let syncedPath: string | null = null;
		const deps = makeDeps({
			extractPathOption: () => "/tmp/custom-agents",
			isInteractive: () => true,
			confirmRestartSync: async () => true,
			normalizeAgentPath: (pathValue) => `${pathValue}-normalized`,
			syncTemplates: async (basePath) => {
				syncedPath = basePath;
			},
		});

		await doRestart({ path: "/tmp/custom-agents" }, deps);

		expect(syncedPath).toBe("/tmp/custom-agents-normalized");
	});

	it("restart skips signet sync when the user declines the sync prompt", async () => {
		let synced = false;
		const deps = makeDeps({
			isInteractive: () => true,
			confirmRestartSync: async () => false,
			syncTemplates: async () => {
				synced = true;
			},
		});

		await doRestart({}, deps);

		expect(synced).toBe(false);
	});

	it("restart honors --no-sync even in an interactive terminal", async () => {
		let synced = false;
		const deps = makeDeps({
			isInteractive: () => true,
			confirmRestartSync: async () => true,
			syncTemplates: async () => {
				synced = true;
			},
		});

		await doRestart({ sync: false }, deps);

		expect(synced).toBe(false);
	});

	it("restart treats deprecated --no-openclaw as --no-sync", async () => {
		let synced = false;
		const deps = makeDeps({
			isInteractive: () => true,
			confirmRestartSync: async () => true,
			syncTemplates: async () => {
				synced = true;
			},
		});

		await doRestart({ openclaw: false }, deps);

		expect(synced).toBe(false);
	});
});

describe("showLogs follow mode", () => {
	it("streams daemon logs without relying on a global EventSource", async () => {
		const logs: string[] = [];
		const originalEventSource = (globalThis as typeof globalThis & { EventSource?: unknown }).EventSource;
		const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logs.push(args.join(" "));
		});
		try {
			(globalThis as typeof globalThis & { EventSource?: unknown }).EventSource = undefined;
			const encoder = new TextEncoder();
			const streamed = [
				'data: {"type":"connected"}\n\n',
				'data: {"timestamp":"2026-05-08T21:05:00.000Z","level":"info","category":"daemon","message":"follow works"}\n\n',
			];
			let requestCount = 0;
			const deps = makeDeps({
				getDaemonStatus: async () => ({
					running: true,
					pid: 42,
					uptime: 1,
					version: "0.115.3",
					host: "127.0.0.1",
					bindHost: "127.0.0.1",
					networkMode: "local",
					extraction: null,
				}),
				fetch: async (input) => {
					requestCount += 1;
					const url = String(input);
					if (url.includes("/api/logs/stream")) {
						return new Response(
							new ReadableStream({
								start(controller) {
									for (const chunk of streamed) {
										controller.enqueue(encoder.encode(chunk));
									}
									controller.close();
								},
							}),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}
					return new Response(JSON.stringify({ logs: [], count: 0 }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				},
			});

			await showLogs({ follow: true }, deps);

			expect(requestCount).toBe(2);
			expect(logs.join("\n")).toContain("Streaming logs");
			expect(logs.join("\n")).toContain("follow works");
		} finally {
			logSpy.mockRestore();
			if (originalEventSource !== undefined) {
				(globalThis as typeof globalThis & { EventSource?: unknown }).EventSource = originalEventSource;
			}
		}
	});
});
describe("showLogs with the daemon stopped", () => {
	const line = (day: string, level: string, message: string, category = "daemon"): string =>
		`${JSON.stringify({ timestamp: `${day}T10:00:00.000Z`, level, category, message })}\n`;

	async function offlineLogs(files: Record<string, string>, options: Parameters<typeof showLogs>[0]): Promise<string> {
		const root = mkdtempSync(join(tmpdir(), "signet-offline-logs-"));
		const logs = join(resolveWorkspaceLayout(root).runtime, "logs");
		mkdirSync(logs, { recursive: true });
		for (const [name, content] of Object.entries(files)) writeFileSync(join(logs, name), content);
		const printed: string[] = [];
		const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			printed.push(args.join(" "));
		});
		try {
			await showLogs(
				options,
				makeDeps({
					agentsDir: root,
					getDaemonStatus: async () => ({
						running: false,
						pid: null,
						uptime: null,
						version: null,
						host: null,
						bindHost: null,
						networkMode: null,
						extraction: null,
					}),
				}),
			);
			return Bun.stripANSI(printed.join("\n"));
		} finally {
			logSpy.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	}

	it("filters by level and category before taking the last lines, across days and rotations", async () => {
		const output = await offlineLogs(
			{
				"signet-2026-01-01.log": line("2026-01-01", "warn", "yesterday") + line("2026-01-01", "info", "noise"),
				"signet-2026-01-02-2026-01-02T01-00-00-000Z.log":
					line("2026-01-02", "error", "rotated") + line("2026-01-02", "warn", "other", "git"),
				"signet-2026-01-02.log": line("2026-01-02", "warn", "active") + line("2026-01-02", "info", "noise").repeat(60),
			},
			{ level: "warn", category: "daemon", lines: "3" },
		);

		expect(output.match(/yesterday|rotated|active|other|noise/g)).toEqual(["yesterday", "rotated", "active"]);
		expect(output).not.toContain("Partial result");
	});

	it("reports a partial result when the read bound is reached", async () => {
		const filler = line("2026-01-02", "info", "x".repeat(1024)).repeat(17 * 1024);
		const output = await offlineLogs(
			{ "signet-2026-01-02.log": line("2026-01-02", "warn", "too-old") + filler },
			{ level: "warn" },
		);

		expect(output).not.toContain("too-old");
		expect(output).toContain("Partial result");
	});
});

describe("daemon exit codes on failure", () => {
	let exitSpy: ReturnType<typeof spyOn>;

	afterEach(() => {
		exitSpy?.mockRestore();
	});

	it("doStart exits with code 1 when startDaemon returns false", async () => {
		exitSpy = spyOn(process, "exit").mockImplementation(() => {
			throw new Error("EXIT_1");
		});

		const deps = makeDeps({ startDaemon: async () => false });

		await expect(doStart({}, deps)).rejects.toThrow("EXIT_1");
		expect(exitSpy).toHaveBeenCalledWith(1);
	});

	for (const status of ["not-ours", "failed"] as const) {
		it(`doStop exits with code 1 and gives the reason when the outcome is ${status} (#2578)`, async () => {
			exitSpy = spyOn(process, "exit").mockImplementation(() => {
				throw new Error("EXIT_1");
			});
			const errors = spyOn(console, "error").mockImplementation(() => {});
			const deps = makeDeps({ stopDaemon: async () => ({ status, reason: `daemon is ${status}` }) });
			try {
				await expect(doStop({}, deps)).rejects.toThrow("EXIT_1");
				expect(exitSpy).toHaveBeenCalledWith(1);
				expect(errors.mock.calls.flat().join("\n")).toContain(`daemon is ${status}`);
			} finally {
				errors.mockRestore();
			}
		});
	}

	it("doRestart exits with code 1 when startDaemon returns false", async () => {
		exitSpy = spyOn(process, "exit").mockImplementation(() => {
			throw new Error("EXIT_1");
		});

		const deps = makeDeps({ startDaemon: async () => false });

		await expect(doRestart({ sync: false }, deps)).rejects.toThrow("EXIT_1");
		expect(exitSpy).toHaveBeenCalledWith(1);
	});

	it("doRestart exits with code 1 and starts nothing when the daemon is not ours", async () => {
		exitSpy = spyOn(process, "exit").mockImplementation(() => {
			throw new Error("EXIT_1");
		});
		let starts = 0;

		const deps = makeDeps({
			isDaemonRunning: async () => true,
			stopDaemon: async () => ({ status: "not-ours", reason: "another workspace" }),
			startDaemon: async () => {
				starts += 1;
				return true;
			},
		});

		await expect(doRestart({ sync: false }, deps)).rejects.toThrow("EXIT_1");
		expect(exitSpy).toHaveBeenCalledWith(1);
		expect(starts).toBe(0);
	});
});

describe.skipIf(process.platform !== "linux")("signet daemon stop against another workspace's daemon (#2578)", () => {
	it("refuses the selected daemon, and --local stops only this workspace's daemon", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-stop-cli-"));
		const workspace = join(root, "own");
		mkdirSync(join(root, "home"), { recursive: true });
		mkdirSync(workspace);
		const env = {
			PATH: process.env.PATH,
			HOME: join(root, "home"),
			TMPDIR: root,
			SIGNET_PATH: workspace,
			SIGNET_PORT: String(await reserveClosedPort()),
			SIGNET_TELEMETRY_OPTOUT: "1",
			NO_COLOR: "1",
		};
		const own = Bun.spawn([process.execPath, "-e", 'console.log("up"); setInterval(() => {}, 1000)'], {
			env: { ...env, SIGNET_DAEMON_ENTRYPOINT: "1" },
			stdout: "pipe",
			stderr: "ignore",
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json({ status: "healthy", pid: process.pid, agentsDir: join(root, "foreign") }),
		});
		const stop = async (...args: string[]): Promise<{ readonly code: number; readonly output: string }> => {
			const child = Bun.spawn([process.execPath, join(import.meta.dir, "../cli.ts"), "daemon", "stop", ...args], {
				env: { ...env, SIGNET_DAEMON_URL: `http://127.0.0.1:${server.port}` },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out, err, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { code, output: out + err };
		};
		try {
			await own.stdout.getReader().read();
			const refused = await stop();
			expect(refused.output).toContain("belongs to another workspace");
			expect(refused.output).not.toContain("Daemon stopped");
			expect(refused.code).toBe(1);
			expect(own.exitCode).toBeNull();

			const stopped = await stop("--local");
			expect(stopped.output).toContain("Daemon stopped");
			expect(stopped.code).toBe(0);
			expect(await own.exited).not.toBe(0);
		} finally {
			own.kill("SIGKILL");
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("launchDashboard", () => {
	let exitSpy: ReturnType<typeof spyOn>;
	let lines: string[];

	beforeEach(() => {
		lines = [];
		spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.join(" "));
		});
		spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			lines.push(args.join(" "));
		});
	});

	afterEach(() => {
		exitSpy?.mockRestore();
		spyOn(console, "log").mockRestore();
		spyOn(console, "error").mockRestore();
	});

	function dashboardDeps(overrides?: {
		getDaemonStatus?: () => Promise<{
			running: boolean;
			pid: number | null;
			uptime: number | null;
			version: string | null;
			host: string | null;
			bindHost: string | null;
			networkMode: string | null;
		}>;
		startDaemon?: () => Promise<boolean>;
		setupUnconfiguredWorkspace?: () => Promise<boolean>;
		daemonTarget?: () => DashboardTarget;
	}) {
		return {
			daemonTarget: () => dashboardTarget(),
			agentsDir: "/tmp/.agents",
			defaultPort: 3850,
			extractPathOption: () => null,
			getDaemonStatus: async () => ({
				running: true,
				pid: 3046866,
				uptime: 54,
				version: "0.156.4",
				host: "127.0.0.1",
				bindHost: "127.0.0.1",
				networkMode: "local",
			}),
			hasDaemonProcess: async () => false,
			isDaemonRunning: async () => false,
			normalizeAgentPath: (pathValue: string) => pathValue,
			signetLogo: () => "signet",
			sleep: async () => {},
			startDaemon: async () => true,
			stopDaemon: async () => daemonStopped,
			openUrl: async (url: string) => {
				lines.push(`OPEN:${url}`);
				return undefined;
			},
			...overrides,
		};
	}
	it("does not claim a start when the daemon is already running", async () => {
		let startCalls = 0;
		const deps = dashboardDeps({
			startDaemon: async () => {
				startCalls += 1;
				return true;
			},
		});
		await launchDashboard({}, deps);
		expect(startCalls).toBe(0);
		expect(lines.join("\n")).not.toContain("Daemon is not running");
		expect(lines.join("\n")).not.toContain("Daemon started");
		expect(lines.join("\n")).toContain("http://127.0.0.1:3850");
	});
	it("does not claim a start when the probe false-negatives but the daemon process was alive the whole time", async () => {
		let statusCalls = 0;
		const deps = dashboardDeps({
			getDaemonStatus: async () => {
				statusCalls += 1;
				if (statusCalls === 1) {
					return {
						running: false,
						pid: 3046866,
						uptime: null,
						version: null,
						host: null,
						bindHost: null,
						networkMode: null,
					};
				}
				return {
					running: true,
					pid: 3046866,
					uptime: 58,
					version: "0.156.4",
					host: "127.0.0.1",
					bindHost: "127.0.0.1",
					networkMode: "local",
				};
			},
		});
		await launchDashboard({}, deps);
		expect(lines.join("\n")).toContain("Daemon is not running. Starting...");
		expect(lines.join("\n")).not.toContain("Daemon started");
		expect(lines.join("\n")).toContain("Daemon is running");
		expect(statusCalls).toBe(2);
	});

	it("claims a start only when the daemon was genuinely absent before", async () => {
		let statusCalls = 0;
		const deps = dashboardDeps({
			getDaemonStatus: async () => {
				statusCalls += 1;
				if (statusCalls === 1) {
					return {
						running: false,
						pid: null,
						uptime: null,
						version: null,
						host: null,
						bindHost: null,
						networkMode: null,
					};
				}
				return {
					running: true,
					pid: 4242,
					uptime: 1,
					version: "0.156.4",
					host: "127.0.0.1",
					bindHost: "127.0.0.1",
					networkMode: "local",
				};
			},
		});
		await launchDashboard({}, deps);
		expect(lines.join("\n")).toContain("Daemon is not running. Starting...");
		expect(lines.join("\n")).toContain("Daemon started");
		expect(lines.join("\n")).toContain("OPEN:http://127.0.0.1:3850");
	});

	it("opens a remote daemon without setting up or starting a local one", async () => {
		const calls: string[] = [];
		const deps = dashboardDeps({
			daemonTarget: () => dashboardTarget({ url: "https://signet.example.com", localWorkspace: false }),
			setupUnconfiguredWorkspace: async () => {
				calls.push("setup");
				return false;
			},
			getDaemonStatus: async () => {
				calls.push("status");
				throw new Error("must not probe the local daemon");
			},
			startDaemon: async () => {
				calls.push("start");
				return true;
			},
		});
		await launchDashboard({}, deps);
		expect(calls).toEqual([]);
		expect(lines).toContain("OPEN:https://signet.example.com");
	});

	it("opens the dashboard signed in through a one-time handoff code when a credential is set", async () => {
		const requests: Array<{ path: string; method: string | undefined }> = [];
		const deps = dashboardDeps({
			daemonTarget: () =>
				dashboardTarget({
					url: "https://signet.example.com",
					localWorkspace: false,
					hasCredential: true,
					fetchDaemonResult: async <T>(path: string, opts?: RequestInit) => {
						requests.push({ path, method: opts?.method });
						return { ok: true, data: (path === "/api/mode" ? { mode: "team" } : { code: "abc-123" }) as T };
					},
				}),
		});
		await launchDashboard({}, deps);
		expect(requests).toEqual([
			{ path: "/api/mode", method: undefined },
			{ path: "/api/auth/handoff", method: "POST" },
		]);
		expect(lines).toContain("OPEN:https://signet.example.com/#signet-handoff=abc-123");
		expect(lines.filter((line) => !line.startsWith("OPEN:")).join("\n")).not.toContain("abc-123");
	});

	it("falls back to the sign-in page when the daemon rejects the handoff", async () => {
		const deps = dashboardDeps({
			daemonTarget: () =>
				dashboardTarget({
					hasCredential: true,
					fetchDaemonResult: async <T>(path: string) =>
						path === "/api/mode"
							? { ok: true as const, data: { mode: "team" } as T }
							: { ok: false as const, reason: "http" as const, status: 401, error: "api key revoked" },
				}),
		});
		await launchDashboard({}, deps);
		expect(lines).toContain("OPEN:http://127.0.0.1:3850");
		expect(lines.join("\n")).toContain("the daemon rejected your credential (api key revoked)");
	});

	it("does not request a handoff without a configured credential", async () => {
		const paths: string[] = [];
		const deps = dashboardDeps({
			daemonTarget: () =>
				dashboardTarget({
					fetchDaemonResult: async <T>(path: string) => {
						paths.push(path);
						return { ok: true, data: { mode: "team" } as T };
					},
				}),
		});
		await launchDashboard({}, deps);
		expect(paths).toEqual(["/api/mode"]);
		expect(lines).toContain("OPEN:http://127.0.0.1:3850");
	});

	it("skips the handoff quietly when the daemon needs no sign-in", async () => {
		const paths: string[] = [];
		const deps = dashboardDeps({
			daemonTarget: () =>
				dashboardTarget({
					hasCredential: true,
					fetchDaemonResult: async <T>(path: string) => {
						paths.push(path);
						return { ok: true, data: { mode: "local" } as T };
					},
				}),
		});
		await launchDashboard({}, deps);
		expect(paths).toEqual(["/api/mode"]);
		expect(lines.join("\n")).not.toContain("Could not open the dashboard signed in");
		expect(lines).toContain("OPEN:http://127.0.0.1:3850");
	});

	it("explains when the daemon cannot report its auth mode", async () => {
		const deps = dashboardDeps({
			daemonTarget: () =>
				dashboardTarget({
					hasCredential: true,
					fetchDaemonResult: async () => ({ ok: false, reason: "http", status: 503, error: "server initializing" }),
				}),
		});
		await launchDashboard({}, deps);
		expect(lines.join("\n")).toContain("(server initializing). Opening it anyway.");
		expect(lines).toContain("OPEN:http://127.0.0.1:3850");
	});

	it("says when no daemon answers at a remote target", async () => {
		const deps = dashboardDeps({
			daemonTarget: () => dashboardTarget({ url: "http://127.0.0.1:9999", localWorkspace: false }),
		});
		await launchDashboard({}, deps);
		expect(lines.join("\n")).toContain("No Signet daemon answered at http://127.0.0.1:9999.");
		expect(lines.join("\n")).toContain("unset SIGNET_DAEMON_URL and daemon.url");
	});

	it("prints a manual URL when the dashboard browser cannot be opened (#1477)", async () => {
		const deps = dashboardDeps();
		deps.openUrl = async () => {
			throw new Error("browser unavailable");
		};

		await launchDashboard({}, deps);

		expect(lines.join("\n")).toContain("Paste this URL into your browser:");
		expect(lines.join("\n")).toContain("http://127.0.0.1:3850");
	});

	it("exits non-zero when the daemon still cannot be reached after start", async () => {
		exitSpy = spyOn(process, "exit").mockImplementation(() => {
			throw new Error("EXIT_1");
		});
		const deps = dashboardDeps({
			getDaemonStatus: async () => ({
				running: false,
				pid: null,
				uptime: null,
				version: null,
				host: null,
				bindHost: null,
				networkMode: null,
			}),
		});
		await expect(launchDashboard({}, deps)).rejects.toThrow("EXIT_1");
		expect(exitSpy).toHaveBeenCalledWith(1);
		expect(lines.join("\n")).toContain("Failed to start daemon");
	});
});

describe("migrate schema typed owner routing", () => {
	for (const state of ["current", "behind", "unavailable"] as const) {
		it(`reports ${state} from the live owner without stopping or restarting it`, async () => {
			const root = mkdtempSync(join(tmpdir(), "migrate-online-"));
			mkdirSync(join(root, "memory"));
			const now = new Date().toISOString();
			const owner = open(join(root, "memory", "memories.db"), { now, networkFilesystem: false });
			if (state === "behind")
				owner.connection().exec(`DELETE FROM schema_migrations WHERE version=${LATEST_SCHEMA_VERSION}`);
			const epoch = owner.epoch;
			let inspections = 0;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (new URL(request.url).pathname === "/health") return Response.json({ agentsDir: root, epoch });
					if (state === "unavailable") return new Response("unavailable", { status: 503 });
					const body: unknown = await request.json();
					if (
						typeof body !== "object" ||
						body === null ||
						!("op" in body) ||
						body.op !== "offline.inspect" ||
						!("payload" in body)
					)
						return new Response("invalid", { status: 400 });
					inspections++;
					return Response.json(owner.call("offline.inspect", body.payload));
				},
			});
			const original = process.env.SIGNET_DAEMON_URL;
			process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${server.port}`;
			const previousExit = process.exitCode;
			process.exitCode = 0;
			const lifecycle: string[] = [];
			const output: string[] = [];
			const log = spyOn(console, "log").mockImplementation((value) => output.push(String(value)));
			try {
				await migrateSchema(
					{},
					makeDeps({
						agentsDir: root,
						isDaemonRunning: async () => true,
						stopDaemon: async () => {
							lifecycle.push("stop");
							return daemonStopped;
						},
						startDaemon: async () => {
							lifecycle.push("start");
							return true;
						},
						sleep: async () => {
							lifecycle.push("sleep");
						},
					}),
				);
				expect(process.exitCode).toBe(state === "current" ? 0 : 1);
				expect(lifecycle).toEqual([]);
				expect(owner.epoch).toBe(epoch);
				expect(inspections).toBe(state === "unavailable" ? 0 : 1);
				if (state === "behind") expect(output.join("\n")).toContain("Stop the daemon explicitly");
				if (state === "unavailable") expect(output.join("\n")).toContain("unavailable");
			} finally {
				process.exitCode = previousExit;
				log.mockRestore();
				if (original === undefined) delete process.env.SIGNET_DAEMON_URL;
				else process.env.SIGNET_DAEMON_URL = original;
				await server.stop(true);
				owner.close();
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
