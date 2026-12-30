import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { persistWorkspaceLayout } from "@signet/core";
import { resolveDaemonLaunchSpec } from "./daemon-launch-spec.js";
import {
	DAEMON_JS_WORKER_FILES,
	buildLaunchdDaemonPlist,
	buildLaunchdDaemonStartArgs,
	buildLaunchdDaemonStopArgs,
	buildSystemdDaemonStartArgs,
	didLaunchdDaemonStart,
	didSystemdDaemonStart,
	daemonStartupLogPath,
	getDaemonStatus,
	hasDaemonProcess,
	inspectDaemonJsBundle,
	resolveBunJsDaemonBundle,
	isDaemonEntrypointEnvironment,
	isDaemonRunning,
	isLaunchdDaemonLoaded,
	launchdDaemonLegacyPlistPath,
	launchdDaemonLabel,
	launchdDaemonPlistPath,
	macOSLaunchAgentAttributionNotice,
	readDaemonLifecycleRecord,
	readDaemonStartFailureDiagnostics,
	readManagedDaemonPid,
	resolveDaemonProbeUrls,
	resolveDaemonChildInspector,
	resolveDaemonInspectorForwarding,
	resolveDaemonLaunchCommand,
	resolveDaemonPaths,
	resolveDaemonPathForRuntime,
	resolveDaemonRuntimeCommand,
	stopDaemon,
	stopManagedDaemonProcess,
	startDaemon,
	waitForDaemonLiveness,
} from "./runtime.js";
import { reserveClosedPort } from "../../../../tests/support/reserve-port";
import { resolveLegacyLaunchdItem } from "../../../../platform/daemon/src/runtime/service/launchd.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("resolveDaemonPaths", () => {
	it("keeps the JavaScript daemon bundle as the default when SIGNET_DIR is set", () => {
		const paths = resolveDaemonPaths({ SIGNET_DIR: "/opt/signet" });
		expect(paths[0]).toBe(join("/opt/signet", "runtime", "daemon-js", "daemon.js"));
	});
});

describe("bun-js daemon bundle selection", () => {
	it("requires the production entrypoint, workers, assets, and external dependencies", () => {
		const bundleDir = mkdtempSync(join(tmpdir(), "signet-daemon-js-bundle-"));
		try {
			writeFileSync(join(bundleDir, "daemon.js"), "export {};");
			for (const worker of DAEMON_JS_WORKER_FILES) writeFileSync(join(bundleDir, worker), "export {};");
			mkdirSync(join(bundleDir, "dashboard"));
			writeFileSync(join(bundleDir, "dashboard", "index.html"), "<!doctype html>");
			mkdirSync(join(bundleDir, "skills"));
			writeFileSync(join(bundleDir, "skills", "README.md"), "skills");
			mkdirSync(join(bundleDir, "vendor"), { recursive: true });
			writeFileSync(join(bundleDir, "vendor", "tiktoken_bg.wasm"), "wasm");
			mkdirSync(join(bundleDir, "vendor", "node_modules", "@firecrawl", "anydoc"), { recursive: true });

			expect(inspectDaemonJsBundle(join(bundleDir, "daemon.js"))).toEqual({
				daemonPath: join(bundleDir, "daemon.js"),
				valid: true,
				missing: [],
			});
			expect(
				resolveDaemonPathForRuntime("bun-js", { SIGNET_DAEMON_JS_PATH: "missing.js" }, join(bundleDir, "daemon.js")),
			).toBe(join(bundleDir, "daemon.js"));
			rmSync(join(bundleDir, "embedding-worker.js"));
			expect(inspectDaemonJsBundle(join(bundleDir, "daemon.js")).missing).toContain("embedding-worker.js");
		} finally {
			rmSync(bundleDir, { recursive: true, force: true });
		}
	});

	it("does not use a JavaScript path for the compiled runtime", () => {
		const daemonPath = join(mkdtempSync(join(tmpdir(), "signet-daemon-runtime-")), "daemon.js");
		try {
			writeFileSync(daemonPath, "export {};");
			expect(resolveDaemonPathForRuntime("compiled", {}, daemonPath)).toBeNull();
		} finally {
			rmSync(join(daemonPath, ".."), { recursive: true, force: true });
		}
	});

	it("does not fall back when an explicit bundle path is incomplete", () => {
		const bundleDir = mkdtempSync(join(tmpdir(), "signet-daemon-js-invalid-"));
		try {
			writeFileSync(join(bundleDir, "daemon.js"), "export {};");
			expect(resolveBunJsDaemonBundle({ SIGNET_DAEMON_JS_PATH: join(bundleDir, "daemon.js") })).toEqual({
				daemonPath: join(bundleDir, "daemon.js"),
				valid: false,
				missing: expect.arrayContaining(["embedding-worker.js"]),
			});
		} finally {
			rmSync(bundleDir, { recursive: true, force: true });
		}
	});

	it("selects a complete bundle from the explicit environment path", () => {
		const bundleDir = mkdtempSync(join(tmpdir(), "signet-daemon-js-path-"));
		try {
			writeFileSync(join(bundleDir, "daemon.js"), "export {};");
			for (const worker of DAEMON_JS_WORKER_FILES) writeFileSync(join(bundleDir, worker), "export {};");
			mkdirSync(join(bundleDir, "dashboard"));
			writeFileSync(join(bundleDir, "dashboard", "index.html"), "<!doctype html>");
			mkdirSync(join(bundleDir, "skills"));
			writeFileSync(join(bundleDir, "skills", "README.md"), "skills");
			mkdirSync(join(bundleDir, "vendor"), { recursive: true });
			writeFileSync(join(bundleDir, "vendor", "tiktoken_bg.wasm"), "wasm");
			mkdirSync(join(bundleDir, "vendor", "node_modules", "@firecrawl", "anydoc"), { recursive: true });
			expect(resolveBunJsDaemonBundle({ SIGNET_DAEMON_JS_PATH: join(bundleDir, "daemon.js") })?.daemonPath).toBe(
				join(bundleDir, "daemon.js"),
			);
		} finally {
			rmSync(bundleDir, { recursive: true, force: true });
		}
	});
});

describe("resolveDaemonProbeUrls", () => {
	it("uses the configured daemon URL instead of hard-coding the default port", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-daemon-probe-url-"));
		try {
			writeFileSync(join(root, "agent.yaml"), "daemon:\n  url: http://127.0.0.1:43127\n");
			expect(resolveDaemonProbeUrls(root, {})).toEqual(["http://127.0.0.1:43127", "http://[::1]:43127"]);
			expect(resolveDaemonProbeUrls(root, { SIGNET_DAEMON_URL: "https://signet.example.test:8443" })).toEqual([
				"https://signet.example.test:8443",
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("daemon entrypoint ownership", () => {
	it("accepts the explicit daemon marker and rejects an unmarked CLI environment", () => {
		expect(isDaemonEntrypointEnvironment("PATH=/usr/bin\u0000SIGNET_DAEMON_ENTRYPOINT=1\u0000")).toBe(true);
		expect(isDaemonEntrypointEnvironment("PATH=/usr/bin\u0000")).toBe(false);
	});
});

describe("resolveDaemonRuntimeCommand", () => {
	it("uses the bundled Node runtime when SIGNET_DIR points at a native bundle install", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-node-"));
		const nodeName = process.platform === "win32" ? "node.exe" : "node";
		const nodePath = join(root, "runtime", "node", "bin", nodeName);
		mkdirSync(join(root, "runtime", "node", "bin"), { recursive: true });
		writeFileSync(nodePath, "", { mode: 0o755 });

		expect(resolveDaemonRuntimeCommand({ SIGNET_DIR: root }, join("/usr/bin", nodeName), "")).toBe(nodePath);

		rmSync(root, { recursive: true, force: true });
	});

	it("resolves bun.exe from PATH when a compiled Windows binary selects bun-js", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-bun-path-"));
		const bunName = process.platform === "win32" ? "bun.exe" : "bun";
		const bunPath = join(root, "bin", bunName);
		try {
			mkdirSync(join(root, "bin"), { recursive: true });
			writeFileSync(bunPath, "", { mode: 0o755 });
			expect(
				resolveDaemonRuntimeCommand(
					{},
					join("/opt/signet", process.platform === "win32" ? "signet.exe" : "signet"),
					join(root, "bin"),
					"bun-js",
				),
			).toBe(bunPath);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("resolveDaemonLaunchCommand", () => {
	it("launches native daemon binaries directly", () => {
		expect(resolveDaemonLaunchCommand("/opt/signet/bin/signet")).toEqual(["/opt/signet/bin/signet"]);
	});

	it("launches JavaScript daemon scripts through the runtime command", () => {
		expect(resolveDaemonLaunchCommand("/opt/signet/runtime/daemon-js/daemon.js")).toEqual([
			process.execPath,
			"/opt/signet/runtime/daemon-js/daemon.js",
		]);
	});
});

describe("macOSLaunchAgentAttributionNotice", () => {
	it("warns when macOS launchd will attribute a JavaScript daemon to Bun", () => {
		const notice = macOSLaunchAgentAttributionNotice("/opt/signet/dist/daemon.js", {
			env: {},
			execPath: "/Users/user/.bun/bin/bun",
			pathValue: "",
			platform: "darwin",
		});

		expect(notice).toContain("Background Activity");
		expect(notice).toContain("Jarred Sumner");
		expect(notice).toContain("compiled Signet binary");
	});

	it("does not warn for native daemon binaries", () => {
		expect(
			macOSLaunchAgentAttributionNotice("/opt/signet/bin/signet", {
				env: {},
				execPath: "/Users/user/.bun/bin/bun",
				pathValue: "",
				platform: "darwin",
			}),
		).toBeNull();
	});

	it("does not warn outside macOS", () => {
		expect(
			macOSLaunchAgentAttributionNotice("/opt/signet/dist/daemon.js", {
				env: {},
				execPath: "/Users/user/.bun/bin/bun",
				pathValue: "",
				platform: "linux",
			}),
		).toBeNull();
	});
});

describe("resolveDaemonChildInspector", () => {
	it("does not forward the inspector setting from a Bun parent", () => {
		expect(resolveDaemonChildInspector({ BUN_INSPECT: "127.0.0.1:9230" }, true)).toBeUndefined();
	});

	it("forwards the inspector setting from a non-Bun parent", () => {
		expect(resolveDaemonChildInspector({ BUN_INSPECT: "127.0.0.1:9230" }, false)).toBe("127.0.0.1:9230");
	});
});

describe("resolveDaemonInspectorForwarding", () => {
	it("moves a Bun daemon inspector behind a discovery-compatible proxy", async () => {
		const forwarding = await resolveDaemonInspectorForwarding({ BUN_INSPECT: "127.0.0.1:9230" }, true);

		expect(forwarding.proxy).toEqual({
			publicInspector: "127.0.0.1:9230",
			targetInspector: expect.stringMatching(/^127\.0\.0\.1:\d+\/json$/),
		});
		expect(forwarding.childInspector).toBe(forwarding.proxy?.targetInspector);
	});

	it("uses the handed-off public inspector when the Bun parent released BUN_INSPECT", async () => {
		const forwarding = await resolveDaemonInspectorForwarding(
			{ BUN_INSPECT: "", SIGNET_INSPECTOR_PUBLIC: "127.0.0.1:9230" },
			true,
		);

		expect(forwarding.proxy?.publicInspector).toBe("127.0.0.1:9230");
	});
});

describe("buildSystemdDaemonStartArgs", () => {
	it("starts daemon in a transient user service with explicit env and log routing", () => {
		const args = buildSystemdDaemonStartArgs({
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/home/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
		});

		expect(args).toContain("--user");
		expect(args).toContain("--collect");
		expect(args).toContain("--property=Type=exec");
		expect(args).toContain("--quiet");
		expect(args).toContain("--setenv=SIGNET_PORT=3850");
		expect(args).toContain("--setenv=SIGNET_HOST=127.0.0.1");
		expect(args).toContain("--setenv=SIGNET_BIND=0.0.0.0");
		expect(args).toContain("--setenv=SIGNET_PATH=/home/user/.agents");
		expect(args).toContain("--setenv=SIGNET_DAEMON_ENTRYPOINT=1");
		expect(args).toContain("--setenv=BUN_INSPECT=");
		expect(args).toContain("--property=StandardError=append:/home/user/.agents/.daemon/logs/startup.log");
		expect(args.slice(-2)).toEqual([process.execPath, "/opt/signet/dist/daemon.js"]);
	});

	it("propagates harness location overrides through systemd and launchd", () => {
		const input = {
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/sandbox/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/sandbox/.agents/.daemon/logs/startup.log",
			telemetryEnv: {
				HOME: "/sandbox",
				XDG_CONFIG_HOME: "/sandbox/.config",
				CODEX_HOME: "/sandbox/codex",
				HERMES_HOME: "/sandbox/hermes",
				KIMI_SHARE_DIR: "/sandbox/kimi",
				KIMI_CODE_HOME: " ",
			},
		};

		const args = buildSystemdDaemonStartArgs(input);
		const plist = buildLaunchdDaemonPlist(input);
		const compactPlist = plist.replace(/>\s+</g, "><");

		for (const [key, value] of [
			["HOME", "/sandbox"],
			["XDG_CONFIG_HOME", "/sandbox/.config"],
			["CODEX_HOME", "/sandbox/codex"],
			["HERMES_HOME", "/sandbox/hermes"],
			["KIMI_SHARE_DIR", "/sandbox/kimi"],
		]) {
			expect(args).toContain(`--setenv=${key}=${value}`);
			expect(compactPlist).toContain(`<key>${key}</key><string>${value}</string>`);
		}
		expect(args.some((arg) => arg.startsWith("--setenv=KIMI_CODE_HOME="))).toBe(false);
		expect(plist).not.toContain("<key>KIMI_CODE_HOME</key>");
	});

	it("propagates the selected runtime through systemd and launchd", () => {
		const input = {
			daemonPath: "/opt/signet/runtime/daemon-js/daemon.js",
			command: [process.execPath, "/opt/signet/runtime/daemon-js/daemon.js"],
			runtime: "bun-js" as const,
			agentsDir: "/home/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
		};

		const args = buildSystemdDaemonStartArgs(input);
		const plist = buildLaunchdDaemonPlist(input);

		expect(args).toContain("--setenv=SIGNET_DAEMON_RUNTIME=bun-js");
		expect(args.slice(-2)).toEqual([process.execPath, input.daemonPath]);
		expect(plist).toMatch(/<key>SIGNET_DAEMON_RUNTIME<\/key>\s*<string>bun-js<\/string>/);
		expect(plist).toContain(`<string>${input.daemonPath}</string>`);
	});

	it("propagates Bun-JS vendor assets through service managers", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-daemon-service-assets-"));
		const bundleDir = join(root, "daemon", "dist");
		const daemonPath = join(bundleDir, "daemon.js");
		const nodePath = join(bundleDir, "vendor", "node_modules");
		const wasmPath = join(bundleDir, "vendor", "tiktoken_bg.wasm");
		try {
			mkdirSync(join(nodePath, "@firecrawl", "anydoc"), { recursive: true });
			writeFileSync(daemonPath, "export {};");
			writeFileSync(wasmPath, "wasm");
			const input = {
				daemonPath,
				command: [process.execPath, daemonPath],
				runtime: "bun-js" as const,
				agentsDir: "/home/user/.agents",
				port: 3850,
				host: "127.0.0.1",
				bind: "0.0.0.0",
				startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
			};
			const args = buildSystemdDaemonStartArgs(input);
			const plist = buildLaunchdDaemonPlist(input);
			expect(args).toContain(`--setenv=NODE_PATH=${nodePath}`);
			expect(args).toContain(`--setenv=SIGNET_TIKTOKEN_WASM_PATH=${wasmPath}`);
			expect(plist).toContain(`<string>${nodePath}</string>`);
			expect(plist).toContain(`<string>${wasmPath}</string>`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("forwards the Bun inspector setting through the transient service boundary", () => {
		const args = buildSystemdDaemonStartArgs({
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/home/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
			bunInspect: "127.0.0.1:9230",
		});

		expect(args).toContain("--setenv=BUN_INSPECT=127.0.0.1:9230");
	});

	it("forwards Bun runtime options through the transient service boundary", () => {
		const args = buildSystemdDaemonStartArgs({
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/home/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
			bunOptions: "--cpu-prof --cpu-prof-dir=/tmp/signet-profile",
		});

		expect(args).toContain("--setenv=BUN_OPTIONS=--cpu-prof --cpu-prof-dir=/tmp/signet-profile");
	});

	it("forwards a startup attempt identifier through service-manager boundaries", () => {
		const input = {
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/home/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
			startAttemptId: "current-attempt",
		};

		expect(buildSystemdDaemonStartArgs(input)).toContain("--setenv=SIGNET_DAEMON_START_ATTEMPT_ID=current-attempt");
		expect(buildLaunchdDaemonPlist(input)).toMatch(
			/<key>SIGNET_DAEMON_START_ATTEMPT_ID<\/key>\s*<string>current-attempt<\/string>/,
		);
	});

	it("forwards Signet variables but not unrelated secrets through service-manager boundaries", () => {
		const input = {
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/home/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
			telemetryEnv: {
				SIGNET_TELEMETRY_ENV: "dev",
				SIGNET_TELEMETRY_OPTOUT: "1",
				SIGNET_TELEMETRY_DEPLOYMENT_ROLE: "ci",
				SIGNET_TELEMETRY_INSTALL_CHANNEL: "package-manager",
				AWS_SECRET_ACCESS_KEY: "must-not-cross-boundary",
			},
		};

		const args = buildSystemdDaemonStartArgs(input);
		const plist = buildLaunchdDaemonPlist(input);

		expect(args).toEqual(
			expect.arrayContaining([
				"--setenv=SIGNET_TELEMETRY_ENV=dev",
				"--setenv=SIGNET_TELEMETRY_OPTOUT=1",
				"--setenv=SIGNET_TELEMETRY_DEPLOYMENT_ROLE=ci",
				"--setenv=SIGNET_TELEMETRY_INSTALL_CHANNEL=package-manager",
			]),
		);
		expect(plist).toContain("<key>SIGNET_TELEMETRY_ENV</key>");
		expect(plist).toContain("<key>SIGNET_TELEMETRY_OPTOUT</key>");
		expect(plist).toContain("<key>SIGNET_TELEMETRY_DEPLOYMENT_ROLE</key>");
		expect(plist).toContain("<key>SIGNET_TELEMETRY_INSTALL_CHANNEL</key>");
		expect(args.join(" ")).not.toContain("AWS_SECRET_ACCESS_KEY");
		expect(plist).not.toContain("AWS_SECRET_ACCESS_KEY");
	});

	it("clears empty inspector settings at the service boundary", () => {
		const input = {
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/home/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/home/user/.agents/.daemon/logs/startup.log",
		};

		const args = buildSystemdDaemonStartArgs({ ...input, bunInspect: "" });
		const plist = buildLaunchdDaemonPlist({ ...input, bunInspect: "" });

		expect(args).toContain("--setenv=BUN_INSPECT=");
		expect(plist).toMatch(/<key>BUN_INSPECT<\/key>\s*<string><\/string>/);
	});
});

describe("buildLaunchdDaemonPlist", () => {
	it("keeps staged connector assets available to launchd health workers", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-launchd-connector-assets-"));
		try {
			mkdirSync(join(root, "dist"));
			mkdirSync(join(root, "connectors", "hermes-agent", "hermes-plugin"), { recursive: true });
			const plist = buildLaunchdDaemonPlist({
				daemonPath: join(root, "dist", "daemon.js"),
				command: [process.execPath, join(root, "dist", "daemon.js")],
				agentsDir: join(root, "workspace"),
				runtime: "bun-js",
				port: 3850,
				host: "127.0.0.1",
				bind: "127.0.0.1",
				startupLogPath: join(root, "startup.log"),
			});
			expect(plist).toContain("<key>SIGNET_CONNECTOR_ASSETS_DIR</key>");
			expect(plist).toContain(`<string>${join(root, "connectors")}</string>`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("starts daemon as a macOS LaunchAgent with explicit env and log routing", () => {
		if (process.platform !== "darwin") return;
		const plist = buildLaunchdDaemonPlist({
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/Users/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/Users/user/.agents/.daemon/logs/startup.log",
			label: "ai.signet.daemon.test",
		});

		expect(plist).toContain("<key>Label</key>");
		expect(plist).toContain("<string>ai.signet.daemon.test</string>");
		expect(plist).toContain("<key>ProgramArguments</key>");
		expect(plist).toContain(`<string>${process.execPath}</string>`);
		expect(plist).toContain("<string>/opt/signet/dist/daemon.js</string>");
		expect(plist).not.toContain("/bin/bash");
		expect(plist).not.toContain("exec");
		expect(plist).toContain("<key>SIGNET_PORT</key>");
		expect(plist).toContain("<string>3850</string>");
		expect(plist).toContain("<key>SIGNET_HOST</key>");
		expect(plist).toContain("<string>127.0.0.1</string>");
		expect(plist).toContain("<key>SIGNET_BIND</key>");
		expect(plist).toContain("<string>0.0.0.0</string>");
		expect(plist).toContain("<key>SIGNET_PATH</key>");
		expect(plist).toContain("<string>/Users/user/.agents</string>");
		expect(plist).toContain("<key>SIGNET_DAEMON_ENTRYPOINT</key>");
		expect(plist).toMatch(/<key>SIGNET_DAEMON_SERVICE<\/key>\s*<string>launchd<\/string>/);
		expect(plist).toMatch(/<key>BUN_INSPECT<\/key>\s*<string><\/string>/);
		expect(plist).toContain("<string>1</string>");
		expect(plist).toContain("<key>HOME</key>");
		expect(plist).toContain("<key>RunAtLoad</key>");
		expect(plist).toContain("<true/>");
		expect(plist).toContain("<key>KeepAlive</key>");
		expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
		expect(plist).toContain("<key>StandardErrorPath</key>");
		expect(plist).toContain("<string>/Users/user/.agents/.daemon/logs/startup.log</string>");
	});

	it("forwards the Bun inspector setting into the persistent launch agent", () => {
		if (process.platform !== "darwin") return;
		const plist = buildLaunchdDaemonPlist({
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/Users/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/Users/user/.agents/.daemon/logs/startup.log",
			bunInspect: "127.0.0.1:9230",
		});

		expect(plist).toContain("<key>BUN_INSPECT</key>");
		expect(plist).toContain("<string>127.0.0.1:9230</string>");
	});

	it("invokes runtime directly without bash wrapper", () => {
		if (process.platform !== "darwin") return;
		const plist = buildLaunchdDaemonPlist({
			daemonPath: "/opt/signet/dist/daemon.js",
			command: [process.execPath, "/opt/signet/dist/daemon.js"],
			agentsDir: "/Users/user/.agents",
			port: 3850,
			host: "127.0.0.1",
			bind: "0.0.0.0",
			startupLogPath: "/Users/user/.agents/.daemon/logs/startup.log",
		});

		const programArgsMatch = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
		expect(programArgsMatch).not.toBeNull();

		const inner = programArgsMatch?.[1] ?? "";
		const strings = [...inner.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]);
		expect(strings).toHaveLength(2);
		expect(strings[0]).toBe(process.execPath);
		expect(strings[1]).toBe("/opt/signet/dist/daemon.js");
		expect(plist).toContain(`<string>${launchdDaemonLabel("/Users/user/.agents")}</string>`);
		expect(strings[0]).toMatch(/^\//);
	});

	it("uses a persistent user LaunchAgent path", () => {
		if (process.platform !== "darwin") return;
		const agentsDir = "/Users/user/.agents";
		expect(launchdDaemonPlistPath(agentsDir, "/Users/user")).toBe(
			`/Users/user/Library/LaunchAgents/${launchdDaemonLabel(agentsDir)}.plist`,
		);
		expect(launchdDaemonPlistPath("/Users/other/.agents", "/Users/user")).not.toBe(
			launchdDaemonPlistPath(agentsDir, "/Users/user"),
		);
	});

	it("keeps the legacy plist path available for migration", () => {
		if (process.platform !== "darwin") return;
		expect(launchdDaemonLegacyPlistPath("/Users/user")).toBe("/Users/user/Library/LaunchAgents/ai.signet.daemon.plist");
	});

	it("uses launchctl bootstrap against the current user launchd domain", () => {
		if (process.platform !== "darwin") return;
		const args = buildLaunchdDaemonStartArgs("/Users/user/Library/LaunchAgents/ai.signet.daemon.plist");
		expect(args[0]).toBe("bootstrap");
		expect(args[1]).toStartWith("gui/");
		expect(args[2]).toBe("/Users/user/Library/LaunchAgents/ai.signet.daemon.plist");
	});

	it("uses launchctl bootout against the current user launchd service", () => {
		if (process.platform !== "darwin") return;
		const label = launchdDaemonLabel("/Users/user/.agents");
		const args = buildLaunchdDaemonStopArgs(label);
		expect(args[0]).toBe("bootout");
		expect(args[1]).toStartWith("gui/");
		expect(args[1]).toEndWith(`/${label}`);
	});
});

describe("resolveLegacyLaunchdItem", () => {
	const resolveLegacy = async (agentsDir: string, plist?: string) => {
		const home = mkdtempSync(join(tmpdir(), "signet-legacy-launchd-"));
		const path = launchdDaemonLegacyPlistPath(home);
		try {
			mkdirSync(dirname(path), { recursive: true });
			if (plist !== undefined) writeFileSync(path, plist);
			const { action, item, workspace } = await resolveLegacyLaunchdItem(agentsDir, home);
			expect(item).toEqual({ label: "ai.signet.daemon", plistPath: path });
			return { action, workspace };
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	};

	it("finds the owner of an old global plist and never claims an unknown one", async () => {
		const plist = "<key>SIGNET_PATH</key>\n<string>/Users/user/Work &amp; Projects</string>";
		const workspace = "/Users/user/Work & Projects";
		expect(await resolveLegacy(workspace, plist)).toEqual({ action: "migrate", workspace });
		expect(await resolveLegacy("/Users/other/.agents", plist)).toEqual({ action: "preserve", workspace });
		expect(await resolveLegacy(workspace, "<plist></plist>")).toEqual({ action: "preserve", workspace: null });
		expect(await resolveLegacy(workspace)).toEqual({ action: "none", workspace: null });
	});
});

describe("didLaunchdDaemonStart", () => {
	it("only treats clean launchctl exits as successful daemon ownership", () => {
		expect(didLaunchdDaemonStart({ status: 0, signal: null, error: undefined })).toBe(true);
		expect(didLaunchdDaemonStart({ status: 1, signal: null, error: undefined })).toBe(false);
		expect(didLaunchdDaemonStart({ status: null, signal: "SIGTERM", error: undefined })).toBe(false);
		expect(didLaunchdDaemonStart({ status: null, signal: null, error: new Error("spawn timed out") })).toBe(false);
	});
});

describe("didSystemdDaemonStart", () => {
	it("only treats clean systemd-run exits as successful daemon ownership", () => {
		expect(didSystemdDaemonStart({ status: 0, signal: null, error: undefined })).toBe(true);
		expect(didSystemdDaemonStart({ status: 1, signal: null, error: undefined })).toBe(false);
		expect(didSystemdDaemonStart({ status: null, signal: "SIGTERM", error: undefined })).toBe(false);
		expect(didSystemdDaemonStart({ status: null, signal: null, error: new Error("spawn timed out") })).toBe(false);
	});
});

describe("readDaemonStartFailureDiagnostics", () => {
	it("prefers startup log stderr when present", () => {
		const lines = readDaemonStartFailureDiagnostics(
			{ startupLogPath: "/tmp/startup.log", platform: "linux", systemdUnitName: "signet-daemon-test" },
			{
				existsSync: () => true,
				readFileSync: () => "first\nsecond\n",
				spawnSync: () => ({ stdout: "" }),
			},
		);

		expect(lines).toEqual(["Daemon failed to start. stderr output:", "first", "second"]);
	});

	it("falls back to the transient systemd unit journal when startup log is empty", () => {
		let command = "";
		let args: readonly string[] = [];
		const lines = readDaemonStartFailureDiagnostics(
			{ startupLogPath: "/tmp/startup.log", platform: "linux", systemdUnitName: "signet-daemon-123" },
			{
				existsSync: () => true,
				readFileSync: () => "",
				spawnSync: (cmd, argv) => {
					command = cmd;
					args = argv;
					return { stdout: "May 13 signet-daemon-123: Fatal error\nMay 13 signet-daemon-123: ENOSPC\n" };
				},
			},
		);

		expect(command).toBe("journalctl");
		expect(args).toContain("--unit");
		expect(args).toContain("signet-daemon-123");
		expect(lines).toEqual([
			"Daemon failed to start. journalctl for signet-daemon-123:",
			"May 13 signet-daemon-123: Fatal error",
			"May 13 signet-daemon-123: ENOSPC",
		]);
	});

	it("reports a new lifecycle exit and its SIGTERM reason before journal details", () => {
		const lines = readDaemonStartFailureDiagnostics(
			{
				startupLogPath: "/tmp/startup.log",
				platform: "linux",
				systemdUnitName: "signet-daemon-123",
				failureKind: "process-exited",
				startupDeadlineMs: 60_000,
				processExit: null,
				lifecycleRecord: {
					state: "clean",
					pid: 42,
					version: "test",
					startedAt: "2026-09-23T04:00:00.000Z",
					exitedAt: "2026-09-23T04:00:02.000Z",
					exitCode: 0,
					reason: "signal:SIGTERM",
				},
			},
			{
				existsSync: () => false,
				readFileSync: () => "",
				spawnSync: () => ({ stdout: "unit stopped\n" }),
			},
		);

		expect(lines[0]).toBe("Daemon process exited before becoming live.");
		expect(lines[1]).toContain("state=clean");
		expect(lines[1]).toContain("reason=signal:SIGTERM");
		expect(lines[2]).toBe("Daemon failed to start. journalctl for signet-daemon-123:");
	});

	it("distinguishes a startup deadline from an observed process exit", () => {
		const lines = readDaemonStartFailureDiagnostics(
			{
				startupLogPath: "/tmp/startup.log",
				failureKind: "deadline",
				startupDeadlineMs: 2_000,
				processExit: null,
				lifecycleRecord: {
					state: "running",
					pid: 43,
					version: "test",
					startedAt: "2026-09-23T04:00:00.000Z",
				},
			},
			{
				existsSync: () => false,
				readFileSync: () => "",
				spawnSync: () => ({ stdout: "" }),
			},
		);

		expect(lines[0]).toBe("Daemon did not become live before the 2-second startup deadline.");
		expect(lines[1]).toContain("state=running");
		expect(lines).toContain("No startup diagnostics were captured.");
	});
});

describe("startDaemon startup diagnostics", () => {
	it("stops waiting when a systemd-launched process records an early SIGTERM", async () => {
		if (process.platform !== "linux") return;
		const previousEnv = {
			PATH: process.env.PATH,
			SIGNET_PATH: process.env.SIGNET_PATH,
			SIGNET_PORT: process.env.SIGNET_PORT,
			SIGNET_DAEMON_URL: process.env.SIGNET_DAEMON_URL,
			SIGNET_HOST: process.env.SIGNET_HOST,
			SIGNET_BIND: process.env.SIGNET_BIND,
			SIGNET_DAEMON_RUNTIME: process.env.SIGNET_DAEMON_RUNTIME,
			BUN_INSPECT: process.env.BUN_INSPECT,
		};
		const previousConsoleError = console.error;
		const errors: string[] = [];
		let root: string | null = null;
		const restoreEnvironment = (key: string, value: string | undefined): void => {
			if (value === undefined) delete process.env[key];
			if (value !== undefined) process.env[key] = value;
		};

		try {
			const port = await reserveClosedPort();
			root = mkdtempSync(join(tmpdir(), "signet-startup-diagnostics-"));
			const agentsDir = join(root, "workspace");
			const memoryDir = join(agentsDir, "memory");
			const binDir = join(root, "bin");
			mkdirSync(memoryDir, { recursive: true });
			mkdirSync(binDir, { recursive: true });
			writeFileSync(join(agentsDir, "agent.yaml"), "name: test\n");
			writeFileSync(join(memoryDir, "memories.db"), "");
			const daemonPath = join(root, "fake-signet");
			writeFileSync(daemonPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			const systemdRunPath = join(binDir, "systemd-run");
			writeFileSync(
				systemdRunPath,
				[
					"#!/bin/sh",
					"set -eu",
					'mkdir -p "$SIGNET_PATH/.daemon"',
					"started=$(date -u '+%Y-%m-%dT%H:%M:%S.%3NZ')",
					`printf '{"state":"clean","pid":4242,"version":"test","startAttemptId":"%s","startedAt":"%s","exitedAt":"%s","exitCode":0,"reason":"signal:SIGTERM"}\\n' "$SIGNET_DAEMON_START_ATTEMPT_ID" "$started" "$started" > "$SIGNET_PATH/.daemon/lifecycle.json"`,
					"exit 0",
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
			const journalPath = join(binDir, "journalctl");
			writeFileSync(journalPath, "#!/bin/sh\nprintf 'synthetic systemd journal\\n'\n", { mode: 0o755 });
			process.env.PATH = `${binDir}${delimiter}${previousEnv.PATH ?? ""}`;
			process.env.SIGNET_PATH = agentsDir;
			process.env.SIGNET_PORT = String(port);
			process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${port}`;
			process.env.SIGNET_HOST = "127.0.0.1";
			process.env.SIGNET_BIND = "127.0.0.1";
			process.env.SIGNET_DAEMON_RUNTIME = "compiled";
			process.env.BUN_INSPECT = "";
			console.error = (...values: unknown[]) => errors.push(values.map(String).join(" "));

			const startedAt = performance.now();
			const started = await startDaemon(
				agentsDir,
				resolveDaemonLaunchSpec(process.env, { runtime: "compiled", daemonPath }),
			);
			const elapsedMs = performance.now() - startedAt;

			expect(started).toBe(false);
			expect(elapsedMs).toBeLessThan(5_000);
			expect(errors.join("\n")).toContain("Daemon process exited before becoming live.");
			expect(errors.join("\n")).toContain("reason=signal:SIGTERM");
			expect(errors.join("\n")).toContain("synthetic systemd journal");
		} finally {
			console.error = previousConsoleError;
			restoreEnvironment("PATH", previousEnv.PATH);
			restoreEnvironment("SIGNET_PATH", previousEnv.SIGNET_PATH);
			restoreEnvironment("SIGNET_PORT", previousEnv.SIGNET_PORT);
			restoreEnvironment("SIGNET_DAEMON_URL", previousEnv.SIGNET_DAEMON_URL);
			restoreEnvironment("SIGNET_HOST", previousEnv.SIGNET_HOST);
			restoreEnvironment("SIGNET_BIND", previousEnv.SIGNET_BIND);
			restoreEnvironment("SIGNET_DAEMON_RUNTIME", previousEnv.SIGNET_DAEMON_RUNTIME);
			restoreEnvironment("BUN_INSPECT", previousEnv.BUN_INSPECT);
			if (root !== null) rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("readManagedDaemonPid", () => {
	it("rejects a pid file that points at another workspace's daemon", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-test-"));
		try {
			const own = join(root, "own");
			const dir = join(own, ".daemon");
			mkdirSync(dir, { recursive: true });
			const deps = (workspace: string) => ({
				daemonPaths: ["/opt/signet/dist/daemon.js"],
				isAlive: () => true,
				readCmd: () => "bun /opt/signet/dist/daemon.js",
				readEnv: () => `SIGNET_DAEMON_ENTRYPOINT=1\u0000SIGNET_PATH=${workspace}\u0000`,
			});

			writeFileSync(join(dir, "pid"), "4242\n");
			expect(readManagedDaemonPid(own, deps(own))).toBe(4242);
			expect(readManagedDaemonPid(own, deps("own"))).toBe(4242);

			expect(readManagedDaemonPid(own, deps(join(root, "foreign")))).toBeNull();
			expect(existsSync(join(dir, "pid"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("accepts a live daemon pid when the command matches the daemon path", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-test-"));
		const dir = join(root, ".daemon");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "pid"), "4242\n");

		const pid = readManagedDaemonPid(root, {
			daemonPaths: ["/opt/signet/dist/daemon.js"],
			isAlive: () => true,
			readCmd: () => "bun /opt/signet/dist/daemon.js",
			readEnv: () => "SIGNET_DAEMON_ENTRYPOINT=1\u0000",
		});

		expect(pid).toBe(4242);

		rmSync(root, { recursive: true, force: true });
	});

	it("reads the managed pid and lifecycle record from runtime/ on a v2 workspace", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-test-"));
		try {
			writeFileSync(join(root, "workspace-layout.json"), `${JSON.stringify({ version: 2 })}\n`);
			const dir = join(root, "runtime");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "pid"), "4343\n");
			writeFileSync(
				join(dir, "lifecycle.json"),
				JSON.stringify({ state: "running", pid: 4343, version: "0.0.0", startedAt: "2026-01-01T00:00:00.000Z" }),
			);

			const pid = readManagedDaemonPid(root, {
				daemonPaths: ["/opt/signet/dist/daemon.js"],
				isAlive: () => true,
				readCmd: () => "bun /opt/signet/dist/daemon.js",
				readEnv: () => "SIGNET_DAEMON_ENTRYPOINT=1\u0000",
			});

			expect(pid).toBe(4343);
			expect(readDaemonLifecycleRecord(root)?.pid).toBe(4343);
			expect(existsSync(join(root, ".daemon"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects a daemon-path CLI process without the daemon entrypoint marker", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-test-"));
		const dir = join(root, ".daemon");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "pid"), "6262\n");

		const pid = readManagedDaemonPid(root, {
			daemonPaths: ["/opt/signet/dist/daemon.js"],
			isAlive: () => true,
			readCmd: () => "bun /opt/signet/dist/daemon.js daemon start",
			readEnv: () => "PATH=/usr/bin\u0000",
		});

		expect(pid).toBeNull();

		rmSync(root, { recursive: true, force: true });
	});

	it("accepts an older global install path for a live daemon pid", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-test-"));
		const dir = join(root, ".daemon");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "pid"), "5252\n");

		const pid = readManagedDaemonPid(root, {
			daemonPaths: ["/home/nicholai/.bun/install/global/node_modules/signetai/dist/daemon.js"],
			isAlive: () => true,
			readCmd: () => "bun /home/nicholai/.bun/install/cache/signetai@0.77.0/node_modules/signetai/dist/daemon.js",
			readEnv: () => "SIGNET_DAEMON_ENTRYPOINT=1\u0000",
		});

		expect(pid).toBe(5252);

		rmSync(root, { recursive: true, force: true });
	});

	it("rejects a live reused pid when the command does not match signet daemon", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-test-"));
		const dir = join(root, ".daemon");
		mkdirSync(dir, { recursive: true });
		const path = join(dir, "pid");
		writeFileSync(path, "7777\n");

		const pid = readManagedDaemonPid(root, {
			daemonPaths: ["/opt/signet/dist/daemon.js"],
			isAlive: () => true,
			readCmd: () => "/usr/bin/python3 /tmp/something-else.py",
			readEnv: () => "PATH=/usr/bin\u0000",
		});

		expect(pid).toBeNull();
		expect(existsSync(path)).toBe(true);

		rmSync(root, { recursive: true, force: true });
	});

	it("cleans up the pid file when the process is no longer alive", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-runtime-test-"));
		const dir = join(root, ".daemon");
		mkdirSync(dir, { recursive: true });
		const path = join(dir, "pid");
		writeFileSync(path, "8888\n");

		const pid = readManagedDaemonPid(root, {
			daemonPaths: ["/opt/signet/dist/daemon.js"],
			isAlive: () => false,
			readCmd: () => null,
		});

		expect(pid).toBeNull();
		expect(existsSync(path)).toBe(false);

		rmSync(root, { recursive: true, force: true });
	});
});

describe("stopManagedDaemonProcess", () => {
	it("terminates the detached process group and releases a child-held port", async () => {
		const port = 39871;
		const holderScript = [
			'const net = require("node:net");',
			"const server = net.createServer();",
			'server.listen(Number(process.env.SIGNET_TEST_PORT), "127.0.0.1");',
			"setInterval(() => {}, 1000);",
		].join(" ");
		const leaderScript = [
			'const { spawn } = require("node:child_process");',
			`spawn(process.execPath, ["-e", ${JSON.stringify(holderScript)}], { env: { ...process.env, SIGNET_TEST_PORT: process.env.SIGNET_TEST_PORT }, stdio: "ignore" });`,
			'setTimeout(() => process.stdout.write("ready\\n"), 100);',
			"setInterval(() => {}, 1000);",
		].join(" ");
		const child = spawn(process.execPath, ["-e", leaderScript], {
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, SIGNET_TEST_PORT: String(port) },
		});
		if (typeof child.pid !== "number") throw new Error("detached child did not expose a pid");

		try {
			await new Promise<void>((resolve, reject) => {
				const deadline = setTimeout(() => reject(new Error("child did not start")), 5000);
				child.stdout?.once("data", () => {
					clearTimeout(deadline);
					resolve();
				});
				child.once("error", reject);
			});

			await new Promise<void>((resolve, reject) => {
				const deadline = setTimeout(() => reject(new Error("child did not bind the test port")), 5000);
				const probe = (): void => {
					const socket = connect({ host: "127.0.0.1", port });
					socket.once("connect", () => {
						clearTimeout(deadline);
						socket.destroy();
						resolve();
					});
					socket.once("error", () => {
						socket.destroy();
						setTimeout(probe, 25);
					});
				};
				probe();
			});

			await stopManagedDaemonProcess(child.pid);

			await new Promise<void>((resolve, reject) => {
				const socket = connect({ host: "127.0.0.1", port });
				socket.once("error", () => {
					socket.destroy();
					resolve();
				});
				socket.once("connect", () => {
					socket.destroy();
					reject(new Error("detached child still holds the port"));
				});
			});
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
		}
	});
});

describe("stopDaemon", () => {
	const launchMarked = (env: Record<string, string>, cwd?: string) => {
		const base: Record<string, string | undefined> = { ...process.env, SIGNET_DAEMON_ENTRYPOINT: "1" };
		Reflect.deleteProperty(base, "SIGNET_PATH");
		Reflect.deleteProperty(base, "SIGNET_WORKSPACE");
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			cwd,
			detached: true,
			stdio: "ignore",
			env: { ...base, ...env },
		});
		if (typeof child.pid !== "number") throw new Error("marked child did not expose a pid");
		return { child, pid: child.pid };
	};
	const waitForMarker = async (pid: number): Promise<void> => {
		for (let i = 0; i < 200; i += 1) {
			try {
				if (isDaemonEntrypointEnvironment(readFileSync(`/proc/${pid}/environ`, "utf-8"))) return;
			} catch {}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		throw new Error(`process ${pid} never exposed the daemon marker`);
	};
	const alive = (pid: number): boolean => {
		try {
			return !readFileSync(`/proc/${pid}/stat`, "utf-8").split(") ")[1]?.startsWith("Z");
		} catch {
			return false;
		}
	};
	const withProbeUrl = async (port: number, run: () => Promise<void>): Promise<void> => {
		const previous = process.env.SIGNET_DAEMON_URL;
		process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${port}`;
		try {
			await run();
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
			if (previous !== undefined) process.env.SIGNET_DAEMON_URL = previous;
		}
	};

	it("stops only marked daemon processes that belong to the requested workspace", async () => {
		if (process.platform !== "linux") return;
		const root = mkdtempSync(join(tmpdir(), "signet-stop-scope-"));
		const own = join(root, "own");
		const foreign = join(root, "foreign");
		mkdirSync(own);
		mkdirSync(foreign);
		const port = await reserveClosedPort();
		const ownDaemon = launchMarked({ SIGNET_PATH: own });
		const foreignDaemon = launchMarked({ SIGNET_PATH: foreign });
		try {
			await waitForMarker(ownDaemon.pid);
			await waitForMarker(foreignDaemon.pid);
			await withProbeUrl(port, async () => {
				expect(await hasDaemonProcess(own)).toBe(true);
				expect((await stopDaemon(own)).status).toBe("stopped");

				expect(alive(ownDaemon.pid)).toBe(false);
				expect(alive(foreignDaemon.pid)).toBe(true);
				expect(await hasDaemonProcess(foreign)).toBe(true);
			});
		} finally {
			if (ownDaemon.child.exitCode === null) ownDaemon.child.kill("SIGKILL");
			if (foreignDaemon.child.exitCode === null) foreignDaemon.child.kill("SIGKILL");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not resolve a daemon's relative workspace against the caller's directory", async () => {
		if (process.platform !== "linux") return;
		const root = mkdtempSync(join(tmpdir(), "signet-stop-relative-"));
		const daemonHome = join(root, "daemon-home");
		const callerHome = join(root, "caller-home");
		mkdirSync(join(daemonHome, "workspace"), { recursive: true });
		mkdirSync(join(callerHome, "workspace"), { recursive: true });
		const port = await reserveClosedPort();
		const previousCwd = process.cwd();
		const daemon = launchMarked({ SIGNET_PATH: "workspace" }, daemonHome);
		try {
			await waitForMarker(daemon.pid);
			process.chdir(callerHome);
			await withProbeUrl(port, async () => {
				expect(await hasDaemonProcess(join(callerHome, "workspace"))).toBe(false);
				expect(await stopDaemon(join(callerHome, "workspace"))).toEqual({ status: "already-stopped" });
				expect(alive(daemon.pid)).toBe(true);
			});
		} finally {
			process.chdir(previousCwd);
			if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
			rmSync(root, { recursive: true, force: true });
		}
	});

	const withDaemons = async (
		reported: (paths: {
			readonly own: string;
			readonly foreign: string;
			readonly pid: number;
			readonly ownPid: number;
		}) => object,
		run: (context: {
			readonly own: string;
			readonly url: string;
			readonly ownPid: number;
			readonly targetPid: number;
		}) => Promise<void>,
	): Promise<void> => {
		const root = mkdtempSync(join(tmpdir(), "signet-stop-instance-"));
		const own = join(root, "own");
		const foreign = join(root, "foreign");
		mkdirSync(join(own, ".daemon"), { recursive: true });
		mkdirSync(foreign);
		const ownDaemon = launchMarked({ SIGNET_PATH: own });
		const target = launchMarked({ SIGNET_PATH: foreign });
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({ status: "healthy", ...reported({ own, foreign, pid: target.pid, ownPid: ownDaemon.pid }) }),
		});
		try {
			await waitForMarker(ownDaemon.pid);
			await waitForMarker(target.pid);
			writeFileSync(join(own, ".daemon", "pid"), `${ownDaemon.pid}\n`);
			const url = `http://127.0.0.1:${server.port}`;
			await withProbeUrl(Number(server.port), () => run({ own, url, ownPid: ownDaemon.pid, targetPid: target.pid }));
		} finally {
			server.stop(true);
			if (ownDaemon.child.exitCode === null) ownDaemon.child.kill("SIGKILL");
			if (target.child.exitCode === null) target.child.kill("SIGKILL");
			rmSync(root, { recursive: true, force: true });
		}
	};

	for (const { name, reported, reason } of [
		{
			name: "serves another workspace",
			reported: ({ foreign, pid }: { foreign: string; pid: number }) => ({ pid, agentsDir: foreign }),
			reason: "belongs to another workspace",
		},
		{ name: "does not report its workspace", reported: () => ({}), reason: "does not report which workspace" },
		{
			name: "reports only the pid of this workspace's daemon",
			reported: ({ ownPid }: { ownPid: number }) => ({ pid: ownPid }),
			reason: "does not report which workspace",
		},
		{
			name: "reports this workspace without a pid",
			reported: ({ own }: { own: string }) => ({ agentsDir: own }),
			reason: "runs on another machine",
		},
		{
			name: "serves the same path on another machine",
			reported: ({ own }: { own: string }) => ({ pid: 2 ** 30, agentsDir: own }),
			reason: "runs on another machine",
		},
		{
			name: "reports this workspace with the pid of another workspace's daemon",
			reported: ({ own, pid }: { own: string; pid: number }) => ({ pid, agentsDir: own }),
			reason: "runs on another machine",
		},
		{
			name: "reports this workspace with the pid of an unrelated process",
			reported: ({ own }: { own: string }) => ({ pid: process.pid, agentsDir: own }),
			reason: "runs on another machine",
		},
	]) {
		it(`refuses a named target that ${name} and changes nothing (#2578)`, async () => {
			if (process.platform !== "linux") return;
			await withDaemons(reported, async ({ own, url, ownPid, targetPid }) => {
				expect(await stopDaemon(own, { url, named: true })).toMatchObject({
					status: "not-ours",
					reason: expect.stringContaining(reason),
				});
				expect(alive(targetPid)).toBe(true);
				expect(alive(ownPid)).toBe(true);
				expect(readFileSync(join(own, ".daemon", "pid"), "utf8")).toBe(`${ownPid}\n`);
			});
		});
	}

	it("stops its own daemon while another workspace answers at the default address, then has nothing to stop", async () => {
		if (process.platform !== "linux") return;
		await withDaemons(
			({ foreign, pid }) => ({ pid, agentsDir: foreign }),
			async ({ own, url, ownPid, targetPid }) => {
				expect(await stopDaemon(own, { url, named: false })).toEqual({ status: "stopped", loginItemRemoved: false });
				expect(alive(ownPid)).toBe(false);
				expect(alive(targetPid)).toBe(true);
				expect(existsSync(join(own, ".daemon", "pid"))).toBe(false);
				writeFileSync(join(own, ".daemon", "pid"), `${targetPid}\n`);
				expect(await stopDaemon(own, { url, named: false })).toEqual({
					status: "already-stopped",
					otherDaemon: { url, workspace: join(dirname(own), "foreign") },
				});
				expect(alive(targetPid)).toBe(true);
				expect(existsSync(join(own, ".daemon", "pid"))).toBe(true);
			},
		);
	});

	it("stops its own daemon by a symlinked path when a foreign responder reports the same pid", async () => {
		if (process.platform !== "linux") return;
		await withDaemons(
			({ foreign, ownPid }) => ({ pid: ownPid, agentsDir: foreign }),
			async ({ own, url, ownPid, targetPid }) => {
				const alias = join(dirname(own), "alias");
				symlinkSync(own, alias);
				expect(await stopDaemon(alias, { url, named: false })).toEqual({ status: "stopped", loginItemRemoved: false });
				expect(alive(ownPid)).toBe(false);
				expect(alive(targetPid)).toBe(true);
			},
		);
	});

	it("also stops a replacement that starts while the old daemon ends", async () => {
		if (process.platform !== "linux") return;
		const root = mkdtempSync(join(tmpdir(), "signet-stop-replacement-"));
		const record = join(root, "replacement");
		const program = `
			process.on("SIGTERM", () => {
				const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
					detached: true,
					stdio: "ignore",
				});
				child.once("spawn", () => {
					require("node:fs").writeFileSync(${JSON.stringify(record)}, String(child.pid));
					process.exit(0);
				});
			});
			setInterval(() => {}, 1000);
			require("node:fs").writeFileSync(${JSON.stringify(join(root, "ready"))}, "");
		`;
		const old = spawn(process.execPath, ["-e", program], {
			detached: true,
			stdio: "ignore",
			env: { ...process.env, SIGNET_DAEMON_ENTRYPOINT: "1", SIGNET_PATH: root },
		});
		try {
			for (let i = 0; i < 400 && !existsSync(join(root, "ready")); i += 1) await Bun.sleep(25);
			const target = { url: `http://127.0.0.1:${await reserveClosedPort()}`, named: false };
			expect((await stopDaemon(root, target)).status).toBe("stopped");
			expect(alive(Number(readFileSync(record, "utf8")))).toBe(false);
		} finally {
			for (const pid of [old.pid, existsSync(record) ? Number(readFileSync(record, "utf8")) : undefined])
				if (pid && alive(pid)) process.kill(pid, "SIGKILL");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("stops the daemon in its PID file when a foreign responder reports the same pid", async () => {
		if (process.platform !== "linux") return;
		const root = mkdtempSync(join(tmpdir(), "signet-stop-collision-"));
		mkdirSync(join(root, ".daemon"));
		const daemon = launchMarked({});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json({ status: "healthy", pid: daemon.pid, agentsDir: join(root, "foreign") }),
		});
		try {
			await waitForMarker(daemon.pid);
			writeFileSync(join(root, ".daemon", "pid"), `${daemon.pid}\n`);
			const url = `http://127.0.0.1:${server.port}`;
			expect((await stopDaemon(root, { url, named: false })).status).toBe("stopped");
			expect(alive(daemon.pid)).toBe(false);
		} finally {
			server.stop(true);
			if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses a named foreign address while its own daemon answers on the other loopback address", async () => {
		if (process.platform !== "linux") return;
		await withDaemons(
			({ foreign, pid }) => ({ pid, agentsDir: foreign }),
			async ({ own, url, ownPid }) => {
				const beside = Bun.serve({
					hostname: "::1",
					port: Number(new URL(url).port),
					fetch: () => Response.json({ status: "healthy", pid: ownPid, agentsDir: own }),
				});
				try {
					expect((await stopDaemon(own, { url, named: true })).status).toBe("not-ours");
					expect(alive(ownPid)).toBe(true);
				} finally {
					beside.stop(true);
				}
			},
		);
	});

	it("changes nothing when no daemon answers at a named target, and stops its own once nothing is named", async () => {
		if (process.platform !== "linux") return;
		const root = mkdtempSync(join(tmpdir(), "signet-stop-silent-"));
		const daemon = launchMarked({ SIGNET_PATH: root });
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("not found", { status: 404 }),
		});
		try {
			await waitForMarker(daemon.pid);
			const url = `http://127.0.0.1:${server.port}`;
			expect(await stopDaemon(root, { url, named: true })).toMatchObject({
				status: "not-ours",
				reason: expect.stringContaining("does not identify itself"),
			});
			const closed = `http://127.0.0.1:${await reserveClosedPort()}`;
			expect(await stopDaemon(root, { url: closed, named: true })).toMatchObject({
				status: "not-ours",
				reason: expect.stringContaining("No daemon answers"),
			});
			expect(alive(daemon.pid)).toBe(true);
			expect((await stopDaemon(root, { url: closed, named: false })).status).toBe("stopped");
			expect(await stopDaemon(root, { url: closed, named: true })).toEqual({
				status: "already-stopped",
				unansweredUrl: closed,
			});
		} finally {
			server.stop(true);
			if (daemon.child.exitCode === null) daemon.child.kill("SIGKILL");
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("has nothing to stop when an unrelated service answers a health check at the default address", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-stop-unrelated-"));
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) =>
				new URL(request.url).pathname === "/health"
					? Response.json({ status: "ok" })
					: new Response("not found", { status: 404 }),
		});
		try {
			const url = `http://127.0.0.1:${server.port}`;
			expect(await stopDaemon(root, { url, named: false })).toEqual({ status: "already-stopped" });
			expect((await stopDaemon(root, { url, named: true })).status).toBe("not-ours");
		} finally {
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses a named target that listens but does not identify itself", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-stop-unidentified-"));
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("not found", { status: 404 }),
		});
		try {
			const url = `http://127.0.0.1:${server.port}`;
			expect((await stopDaemon(root, { url, named: true })).status).toBe("not-ours");
			expect(await stopDaemon(root, { url, named: false })).toEqual({ status: "already-stopped" });
		} finally {
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports a failure while a daemon of this workspace still answers", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-stop-remains-"));
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json({ status: "healthy", agentsDir: root }),
		});
		try {
			const outcome = await stopDaemon(root, { url: `http://127.0.0.1:${server.port}`, named: false });
			expect(outcome).toMatchObject({ status: "failed", reason: expect.stringContaining("still answers") });
		} finally {
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("daemonStartupLogPath", () => {
	it("keeps the macOS LaunchAgent log outside the workspace runtime directory", () => {
		const darwin = daemonStartupLogPath("/Users/u/.agents", "darwin", "/Users/u");
		expect(darwin.startsWith("/Users/u/Library/Logs/Signet/")).toBe(true);
		expect(darwin.endsWith(".startup.log")).toBe(true);
		expect(darwin).not.toContain("/.agents/");
	});

	it("uses the resolved runtime log directory elsewhere", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-startup-log-"));
		try {
			expect(daemonStartupLogPath(root, "linux")).toBe(join(root, ".daemon", "logs", "startup.log"));
			persistWorkspaceLayout(root, { version: 2 });
			expect(daemonStartupLogPath(root, "linux")).toBe(join(root, "runtime", "logs", "startup.log"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("getDaemonStatus", () => {
	it("single-flights concurrent daemon status probes", async () => {
		let healthRequests = 0;
		let statusRequests = 0;
		const healthResolvers: Array<(response: Response) => void> = [];
		globalThis.fetch = (async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith("/health")) {
				healthRequests += 1;
				return new Promise<Response>((resolve) => {
					healthResolvers.push(resolve);
				});
			}
			if (url.endsWith("/api/status")) {
				statusRequests += 1;
				return Response.json({ pid: 42, uptime: 10, version: "0.199.32" });
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		const first = getDaemonStatus();
		const second = getDaemonStatus();
		expect(first).toBe(second);
		await Promise.resolve();
		expect(healthRequests).toBe(2);
		expect(statusRequests).toBe(0);
		expect(healthResolvers).toHaveLength(2);
		for (const resolve of healthResolvers) resolve(new Response("ok", { status: 200 }));
		const [firstStatus, secondStatus] = await Promise.all([first, second]);
		expect(firstStatus.running).toBe(true);
		expect(secondStatus.running).toBe(true);
		expect(statusRequests).toBe(2);
	});

	it("single-flights concurrent liveness checks without waiting on metadata health", async () => {
		const requests: string[] = [];
		const resolvers: Array<(response: Response) => void> = [];
		globalThis.fetch = (async (input: string | URL) => {
			const url = String(input);
			requests.push(url);
			if (url.endsWith("/health/live")) {
				return new Promise<Response>((resolve) => resolvers.push(resolve));
			}
			return new Response("unexpected probe", { status: 500 });
		}) as typeof fetch;

		const first = isDaemonRunning();
		const second = isDaemonRunning();
		await Promise.resolve();
		expect(requests).toHaveLength(2);
		expect(resolvers).toHaveLength(2);
		for (const resolve of resolvers) resolve(new Response("ok", { status: 200 }));
		expect(await first).toBe(true);
		expect(await second).toBe(true);
		expect(requests.every((url) => url.endsWith("/health/live"))).toBe(true);
	});

	it("bounds startup liveness polling while allowing readiness to resolve", async () => {
		let requests = 0;
		let now = 0;
		globalThis.fetch = (async (input: string | URL) => {
			expect(String(input)).toEndWith("/health/live");
			requests += 1;
			return new Response("ok", { status: requests >= 6 ? 200 : 503 });
		}) as typeof fetch;

		const result = await waitForDaemonLiveness(
			1000,
			() => false,
			async (ms) => {
				now += ms;
			},
			() => now,
		);

		expect(result).toBe(true);
		expect(now).toBe(750);
		expect(requests).toBe(6);
	});

	it("stops startup polling when the current attempt records a terminal lifecycle", async () => {
		let now = 0;
		let requests = 0;
		globalThis.fetch = (async (_input: string | URL) => {
			requests += 1;
			return new Response("not live", { status: 503 });
		}) as typeof fetch;
		const currentRecord = {
			state: "clean" as const,
			pid: 42,
			version: "test",
			startedAt: "1970-01-01T00:00:02.000Z",
			startAttemptId: "current-attempt",
			exitedAt: "1970-01-01T00:00:03.000Z",
			exitCode: 0,
			reason: "signal:SIGTERM",
		};

		const result = await waitForDaemonLiveness(
			10_000,
			() => false,
			async (ms) => {
				now += ms;
			},
			() => now,
			{
				read: () => currentRecord,
				startAttemptId: "current-attempt",
				attemptStartedAt: 0,
			},
		);

		expect(result).toBe(false);
		expect(now).toBe(250);
		expect(requests).toBe(0);
	});

	it("ignores terminal lifecycle records from another startup attempt", async () => {
		let now = 0;
		let requests = 0;
		globalThis.fetch = (async (_input: string | URL) => {
			requests += 1;
			return new Response("live", { status: 200 });
		}) as typeof fetch;
		const unrelatedTerminalRecord = {
			state: "error" as const,
			pid: 42,
			version: "test",
			startedAt: "1970-01-01T00:00:02.000Z",
			startAttemptId: "other-attempt",
			systemdUnit: "signet-daemon-123",
			exitedAt: "1970-01-01T00:00:03.000Z",
			exitCode: 1,
		};

		const result = await waitForDaemonLiveness(
			10_000,
			() => false,
			async (ms) => {
				now += ms;
			},
			() => now,
			{
				read: () => unrelatedTerminalRecord,
				startAttemptId: "current-attempt",
				attemptStartedAt: 0,
				systemdUnitName: "signet-daemon-123",
			},
		);

		expect(result).toBe(true);
		expect(now).toBe(250);
		expect(requests).toBeGreaterThan(0);
	});

	it("ignores a matching lifecycle record created before the current startup attempt", async () => {
		let now = 1000;
		let requests = 0;
		globalThis.fetch = (async (_input: string | URL) => {
			requests += 1;
			return new Response("live", { status: 200 });
		}) as typeof fetch;
		const previousRecord = {
			state: "clean" as const,
			pid: 41,
			version: "test",
			startedAt: "1970-01-01T00:00:00.500Z",
			exitedAt: "1970-01-01T00:00:00.600Z",
			exitCode: 0,
			reason: "signal:SIGTERM",
			startAttemptId: "current-attempt",
		};

		const result = await waitForDaemonLiveness(
			10_000,
			() => false,
			async (ms) => {
				now += ms;
			},
			() => now,
			{
				read: () => previousRecord,
				startAttemptId: "current-attempt",
				attemptStartedAt: 1000,
			},
		);

		expect(result).toBe(true);
		expect(now).toBe(1250);
		expect(requests).toBeGreaterThan(0);
	});

	it("uses the exact systemd unit for lifecycle records from older daemon artifacts", async () => {
		let now = 0;
		let requests = 0;
		globalThis.fetch = (async (_input: string | URL) => {
			requests += 1;
			return new Response("not live", { status: 503 });
		}) as typeof fetch;
		const legacyTerminalRecord = {
			state: "error" as const,
			pid: 42,
			version: "test",
			startedAt: "1970-01-01T00:00:02.000Z",
			systemdUnit: "signet-daemon-123",
			exitCode: 1,
		};

		const result = await waitForDaemonLiveness(
			10_000,
			() => false,
			async (ms) => {
				now += ms;
			},
			() => now,
			{
				read: () => legacyTerminalRecord,
				startAttemptId: "current-attempt",
				attemptStartedAt: 0,
				systemdUnitName: "signet-daemon-123",
			},
		);

		expect(result).toBe(false);
		expect(now).toBe(250);
		expect(requests).toBe(0);
	});

	it("does not mistake a previous terminal lifecycle record for the current startup", async () => {
		let now = 0;
		let requests = 0;
		globalThis.fetch = (async (_input: string | URL) => {
			requests += 1;
			return new Response("live", { status: 200 });
		}) as typeof fetch;
		const previousRecord = {
			state: "clean" as const,
			pid: 41,
			version: "test",
			startedAt: "1970-01-01T00:00:01.000Z",
			exitedAt: "1970-01-01T00:00:03.000Z",
			exitCode: 0,
			reason: "signal:SIGTERM",
		};

		const result = await waitForDaemonLiveness(
			10_000,
			() => false,
			async (ms) => {
				now += ms;
			},
			() => now,
			{ read: () => previousRecord, startAttemptId: "current-attempt", attemptStartedAt: 0 },
		);

		expect(result).toBe(true);
		expect(now).toBe(250);
		expect(requests).toBeGreaterThan(0);
	});

	it("parses extraction provider degradation from /api/status", async () => {
		globalThis.fetch = async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith("/api/status/workspace")) {
				return Response.json({
					agentId: "default",
					memoryCount: 190,
					capturedSessionCount: 17,
					schema: "cli-v1",
					needsMigration: true,
					ontology: {
						entityCount: 3,
						aspectCount: 4,
						attributeCount: 5,
						claimCount: 6,
						constraintCount: 7,
						dependencyCount: 8,
						unassignedMemoryCount: 9,
						coveragePercent: 95.3,
					},
				});
			}
			if (url.endsWith("/api/diagnostics/openclaw")) {
				return Response.json({
					status: "connected",
					lastHeartbeat: "2026-06-25T00:00:00.000Z",
					pluginVersion: "test-plugin",
					hooksRegistered: ["before_prompt_build"],
					hooksSucceeded: 2,
					hooksFailed: 1,
					lastLatencyMs: 42,
					lastError: "daemon returned no prompt memory injection",
				});
			}
			if (url.endsWith("/health")) {
				return new Response("ok", { status: 200 });
			}
			if (url.endsWith("/api/status")) {
				return Response.json({
					pid: 42,
					uptime: 123,
					version: "0.77.4",
					host: "127.0.0.1",
					bindHost: "127.0.0.1",
					networkMode: "local",
					agentsDir: "/tmp/status-workspace",
					workspaceLayout: {
						version: 1,
						upgrade: { state: "blocked", reason: "runtime already exists", at: "2026-10-04T00:00:00.000Z" },
					},
					dreaming: { enabled: true, workerRunning: true, blockedBy: "no_provider" },
					resources: {
						rss: 169,
						heapUsed: 106,
						physicalFootprint: 2867,
						peakPhysicalFootprint: 3584,
					},
					providerResolution: {
						extraction: {
							configured: "claude-code",
							resolved: "claude-code",
							effective: "ollama",
							fallbackProvider: "ollama",
							status: "degraded",
							degraded: true,
							reason: "Claude Code CLI not found during extraction startup preflight",
							blockedBy: ["missing credential", 42, "", "account state missing"],
							since: "2026-03-26T00:00:00.000Z",
							enabled: true,
							paused: false,
							workerRunning: true,
							ready: true,
							blockedReason: null,
						},
					},
					pipeline: {
						queue: {
							memory: {
								pending: 0,
								leased: 0,
								completed: 0,
								failed: 0,
								dead: 0,
								oldestAgeSec: 0,
								oldestDeadAgeSec: 0,
								lastError: null,
								completeness: "unknown",
							},
							summary: null,
						},
						dreaming: { status: "deferred", reason: "system_pressure", checkedAt: "2026-08-11T15:00:00.000Z" },
					},
				});
			}
			return new Response("not found", { status: 404 });
		};

		const status = await getDaemonStatus();
		expect(status.running).toBe(true);
		expect(status.probe.status).toBe("healthy");
		expect(status.probe.readinessReasons).toBeUndefined();
		expect(status.workspacePath).toBe("/tmp/status-workspace");
		expect(status.workspaceLayoutUpgrade).toBe("runtime already exists");
		expect(status.dreaming).toEqual({ enabled: true, workerRunning: true, blockedBy: "no_provider" });
		expect(status.workspaceStats).toEqual({
			agentId: "default",
			memoryCount: 190,
			capturedSessionCount: 17,
			schema: "cli-v1",
			needsMigration: true,
			ontology: {
				entityCount: 3,
				aspectCount: 4,
				attributeCount: 5,
				claimCount: 6,
				constraintCount: 7,
				dependencyCount: 8,
				unassignedMemoryCount: 9,
				coveragePercent: 95.3,
			},
		});
		expect(status.queue?.memory).toEqual({
			pending: null,
			leased: null,
			completed: null,
			failed: null,
			dead: null,
			oldestAgeSec: null,
			oldestDeadAgeSec: null,
			lastError: null,
			completeness: "unknown",
		});
		expect(status.scheduler).toEqual({
			status: "deferred",
			reason: "system_pressure",
			checkedAt: "2026-08-11T15:00:00.000Z",
		});
		expect(status.extraction).toEqual({
			configured: "claude-code",
			resolved: "claude-code",
			effective: "ollama",
			fallbackProvider: "ollama",
			status: "degraded",
			degraded: true,
			reason: "Claude Code CLI not found during extraction startup preflight",
			blockedBy: ["missing credential", "account state missing"],
			since: "2026-03-26T00:00:00.000Z",
			enabled: true,
			paused: false,
			workerRunning: true,
			ready: true,
			blockedReason: null,
			hasWorkloadState: true,
		});
		expect(status.resources).toEqual({
			rss: 169,
			heapUsed: 106,
			physicalFootprint: 2867,
			peakPhysicalFootprint: 3584,
		});
		expect(status.openclaw).toEqual({
			status: "connected",
			lastHeartbeat: "2026-06-25T00:00:00.000Z",
			pluginVersion: "test-plugin",
			hooksRegistered: ["before_prompt_build"],
			hooksSucceeded: 2,
			hooksFailed: 1,
			lastLatencyMs: 42,
			lastError: "daemon returned no prompt memory injection",
		});
	});

	it("keeps the probe healthy when /health/ready reports ready", async () => {
		globalThis.fetch = async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith("/health/ready")) {
				return Response.json({
					status: "ready",
					version: "0.148.0",
					shuttingDown: false,
					checks: { db: true, migrations: true },
					reasons: [],
				});
			}
			if (url.endsWith("/health")) {
				return new Response("ok", { status: 200 });
			}
			if (url.endsWith("/api/status")) {
				return Response.json({ pid: 42, uptime: 10, version: "0.148.0" });
			}
			return new Response("not found", { status: 404 });
		};

		const status = await getDaemonStatus();
		expect(status.running).toBe(true);
		expect(status.probe.status).toBe("healthy");
		expect(status.probe.readinessReasons).toBeUndefined();
	});

	it("reports why a live daemon refused a newer database", async () => {
		const message = "Database schema version 207 is newer than this build supports (206). Update Signet.";
		globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
			const url = String(input);
			if (url.endsWith("/health/live")) return Response.json({ status: "failed", pid: 42 });
			return Response.json({ status: "failed", error: "DB_SCHEMA_TOO_NEW", message }, { status: 503 });
		}, fetch);
		const status = await getDaemonStatus();
		expect(status.running).toBe(false);
		expect(status.probe).toMatchObject({ status: "start-failed", listenerPresent: true, processPid: 42 });
		expect(status.probe.detail).toContain(message);
	});

	it("marks the probe degraded with reasons when /health/ready reports not_ready", async () => {
		globalThis.fetch = async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith("/health/ready")) {
				return Response.json(
					{
						status: "not_ready",
						version: "0.148.0",
						shuttingDown: false,
						checks: { db: true, migrations: false },
						reasons: ["pending migrations"],
					},
					{ status: 503 },
				);
			}
			if (url.endsWith("/health")) {
				return new Response("ok", { status: 200 });
			}
			if (url.endsWith("/api/status")) {
				return Response.json({ pid: 42, uptime: 10, version: "0.148.0" });
			}
			return new Response("not found", { status: 404 });
		};

		const status = await getDaemonStatus();
		expect(status.running).toBe(true);
		expect(status.probe.status).toBe("degraded");
		expect(status.probe.readinessReasons).toEqual(["pending migrations"]);
		expect(status.probe.detail).toContain("readiness degraded");
	});
});

describe("isLaunchdDaemonLoaded", () => {
	it("never probes launchctl off macOS", () => {
		let spawned = false;
		const loaded = isLaunchdDaemonLoaded({
			platform: "linux",
			spawnSync: (_command, _args, _options) => {
				spawned = true;
				return { status: 0 };
			},
		});
		expect(loaded).toBe(false);
		expect(spawned).toBe(false);
	});

	it("reports loaded for the requested workspace label", () => {
		let args: readonly string[] = [];
		const agentsDir = "/Users/user/.agents";
		const loaded = isLaunchdDaemonLoaded(agentsDir, {
			platform: "darwin",
			spawnSync: (_command, probeArgs) => {
				args = probeArgs;
				return { status: 0 };
			},
		});

		expect(loaded).toBe(true);
		expect(args).toContain(
			`gui/${typeof process.getuid === "function" ? process.getuid() : "user"}/${launchdDaemonLabel(agentsDir)}`,
		);
	});

	it("reports not loaded when launchctl print fails (no such job)", () => {
		const loaded = isLaunchdDaemonLoaded({
			platform: "darwin",
			spawnSync: () => ({ status: 3 }),
		});
		expect(loaded).toBe(false);
	});
});
