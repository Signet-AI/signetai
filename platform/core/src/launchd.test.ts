import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
	buildLaunchdEnvironment,
	buildLaunchdPlist,
	daemonOutputLogs,
	findLaunchdExecutable,
	launchdDaemonLabel,
	resolveLaunchdExecutable,
} from "./launchd";
import { persistWorkspaceLayout } from "./workspace-layout";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("launchd environment", () => {
	it("adds the user's install prefixes when launchd supplies a minimal PATH", () => {
		const home = mkdtempSync(join(tmpdir(), "signet-launchd-home-"));
		temporaryDirectories.push(home);
		const bunBin = join(home, ".bun", "bin");
		const userBin = join(home, "bin");
		mkdirSync(bunBin, { recursive: true });
		mkdirSync(userBin, { recursive: true });
		for (const [directory, name] of [
			[bunBin, "bun"],
			[userBin, "git"],
		] as const) {
			const executable = join(directory, name);
			writeFileSync(executable, "#!/bin/sh\n");
			chmodSync(executable, 0o755);
		}

		const environment = buildLaunchdEnvironment({
			environment: { HOME: home, PATH: "/usr/bin:/bin" },
			home,
		});

		expect(environment.PATH.split(":")).toContain(bunBin);
		expect(environment.PATH.split(":")).toContain(userBin);
		expect(environment.PATH.split(":")).toContain("/usr/bin");
	});

	it("resolves critical executables from the install-time PATH and preserves their directories", () => {
		const directory = mkdtempSync(join(tmpdir(), "signet-launchd-path-"));
		temporaryDirectories.push(directory);
		const bin = join(directory, "bin");
		mkdirSync(bin);
		for (const name of ["git", "bun", "npx", "python3"]) {
			const executable = join(bin, name);
			writeFileSync(executable, "#!/bin/sh\n");
			chmodSync(executable, 0o755);
		}

		const environment = buildLaunchdEnvironment({
			environment: { HOME: "/Users/user", PATH: bin },
			pathValue: bin,
			values: { SIGNET_PATH: "/Users/user/.agents" },
		});

		expect(resolveLaunchdExecutable("git", { environment: { HOME: "/Users/user" }, pathValue: bin })).toBe(
			join(bin, "git"),
		);
		expect(environment.PATH.split(":")).toContain(bin);
		expect(environment.HOME).toBe("/Users/user");
		expect(environment.SIGNET_PATH).toBe("/Users/user/.agents");
	});

	it("finds an existing launchd executable without changing fallback resolution", () => {
		const directory = mkdtempSync(join(tmpdir(), "signet-launchd-existing-"));
		temporaryDirectories.push(directory);
		const bin = join(directory, "bin");
		mkdirSync(bin);
		const executable = join(bin, "python3");
		writeFileSync(executable, "#!/bin/sh\n");
		chmodSync(executable, 0o755);

		expect(findLaunchdExecutable("python3", { environment: { HOME: "/Users/user" }, pathValue: bin })).toBe(executable);
		expect(resolveLaunchdExecutable("python3", { environment: { HOME: "/Users/user" }, pathValue: bin })).toBe(
			executable,
		);
	});

	it("passes the resolved launchd environment to a spawned child", () => {
		const directory = mkdtempSync(join(tmpdir(), "signet-launchd-spawn-"));
		temporaryDirectories.push(directory);
		const bin = join(directory, "bin");
		mkdirSync(bin);
		const executable = join(bin, "python3");
		writeFileSync(executable, "#!/bin/sh\nprintf '%s' \"$PATH\"\n");
		chmodSync(executable, 0o755);

		const environment = buildLaunchdEnvironment({
			environment: { HOME: "/Users/user", PATH: bin },
			pathValue: bin,
		});
		const resolvedPython = resolveLaunchdExecutable("python3", { environment: { HOME: "/Users/user", PATH: bin } });
		const result = spawnSync(resolvedPython, [], { env: environment, encoding: "utf8" });

		expect(result.status).toBe(0);
		expect(result.stdout).toContain(bin);
		expect(environment.PATH.split(":")).toContain(bin);
	});

	it("puts the resolved environment in the launchd plist", () => {
		const environment = buildLaunchdEnvironment({
			environment: { HOME: "/Users/user", PATH: "/Users/user/.bun/bin:/usr/bin" },
			values: { SIGNET_PATH: "/Users/user/.agents" },
		});
		const plist = buildLaunchdPlist({
			label: "ai.signet.daemon",
			programArguments: ["/Users/user/.bun/bin/bun", "/opt/signet/daemon.js"],
			environment,
			workingDirectory: "/Users/user/.agents",
			standardOutPath: "/dev/null",
			standardErrorPath: "/Users/user/.agents/.daemon/logs/startup.log",
		});

		expect(plist).toContain("<key>PATH</key>");
		expect(plist).toContain("/Users/user/.bun/bin");
		expect(plist).toContain("/usr/bin");
		expect(plist).toContain("<key>SIGNET_PATH</key>");
		expect(plist).toContain("<string>/Users/user/.agents</string>");
		expect(plist).toContain("<key>ProcessType</key>\n\t<string>Interactive</string>");
	});

	it("escapes plist values so PATH and workspace paths remain valid XML", () => {
		const plist = buildLaunchdPlist({
			label: "ai.signet.daemon",
			programArguments: ["/opt/signet/daemon.js"],
			environment: { PATH: "/Users/user/bin", SIGNET_PATH: "/Users/user/Work & Projects" },
			workingDirectory: "/Users/user/Work & Projects",
			standardOutPath: "/dev/null",
			standardErrorPath: "/Users/user/Work & Projects/startup.log",
		});

		expect(plist).toContain("Work &amp; Projects");
		expect(plist).not.toContain("Work & Projects");
	});
});

describe("daemon output logs", () => {
	function workspace(): string {
		const root = mkdtempSync(join(tmpdir(), "signet-output-logs-"));
		temporaryDirectories.push(root);
		return root;
	}

	it("keeps every log outside the workspace on Windows, one set for each workspace", () => {
		const root = workspace();
		const local = join(root, "local");
		const logs = daemonOutputLogs(root, "win32", join(root, "home"), local);
		const label = launchdDaemonLabel(root);
		expect(logs).toEqual({
			startup: join(local, "Signet", "Logs", `${label}.startup.log`),
			desktopOut: join(local, "Signet", "Logs", `${label}.out.log`),
			desktopErr: join(local, "Signet", "Logs", `${label}.err.log`),
		});
		expect(daemonOutputLogs(join(root, "other"), "win32", root, local).startup).not.toBe(logs.startup);
		for (const unset of ["", " "])
			expect(dirname(daemonOutputLogs(root, "win32", root, unset).desktopErr)).toBe(
				join(root, "AppData", "Local", "Signet", "Logs"),
			);
		persistWorkspaceLayout(root, { version: 2 });
		expect(daemonOutputLogs(root, "win32", join(root, "home"), local)).toEqual(logs);
	});

	it("keeps only the launchd startup log outside the workspace on macOS", () => {
		const root = workspace();
		const logs = daemonOutputLogs(root, "darwin", "/Users/u");
		expect(logs.startup).toBe(join("/Users/u", "Library", "Logs", "Signet", `${launchdDaemonLabel(root)}.startup.log`));
		expect(logs.desktopErr).toBe(join(root, ".daemon", "logs", "daemon.err.log"));
	});

	it("follows the workspace layout on Linux", () => {
		const root = workspace();
		for (const [version, runtime] of [
			[1, ".daemon"],
			[2, "runtime"],
		] as const) {
			persistWorkspaceLayout(root, { version });
			const directory = join(root, runtime, "logs");
			expect(daemonOutputLogs(root, "linux")).toEqual({
				startup: join(directory, "startup.log"),
				desktopOut: join(directory, "daemon.out.log"),
				desktopErr: join(directory, "daemon.err.log"),
			});
		}
	});
});
