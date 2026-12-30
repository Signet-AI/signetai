import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { NATIVE_BINARY_MAX_BYTES } from "./native-release-limits";
import {
	clipUpdateOutput,
	parseExecutableVersion,
	parseNativeReleaseManifest,
	verifyExecutableVersion,
} from "./install";
import {
	MAX_UPDATE_INTERVAL_SECONDS,
	MIN_UPDATE_INTERVAL_SECONDS,
	canUpdateDesktopFromSourceSync,
	categorizeUpdateError,
	checkForUpdates,
	detectDesktopInstall,
	finalizeSuccessfulUpdateInstall,
	getUpdateState,
	initUpdateSystem,
	normalizeTargetVersion,
	npmTagForUpdateChannel,
	parseBooleanFlag,
	parseUpdateChannel,
	parseUpdateInterval,
	runUpdate,
	selectUpdateTarget,
	updateDesktopInstallAfterUpdate,
} from "./system";

const UPDATE_SYSTEM_SRC = readFileSync(join(__dirname, "system.ts"), "utf-8");
const UPDATE_INSTALL_SRC = readFileSync(join(__dirname, "install.ts"), "utf-8");

function mustMatch(src: string, pattern: RegExp): string {
	const match = src.match(pattern);
	expect(match).not.toBeNull();
	if (!match) {
		throw new Error(`expected source to match ${pattern}`);
	}
	return match[0];
}

describe("Issue 1697: shared update logic does not start daemon runtime work", () => {
	it("exits after importing update-system in a short-lived process", () => {
		const updateSystemUrl = pathToFileURL(join(__dirname, "system.ts")).href;
		const result = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(updateSystemUrl)});`], {
			stdio: "ignore",
			timeout: 1500,
		});

		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
	});
});

describe("Issue 322: verify installed version after update install", () => {
	it("prefers the direct native install when an npm daemon coexists with it", () => {
		expect(
			selectUpdateTarget({
				target: {
					kind: "package-manager",
					family: "npm",
					executablePath: "/opt/homebrew/lib/node_modules/signetai/native/signet",
				},
				installations: [],
				inactive: [
					{
						method: "native",
						executablePath: "/Users/test/.local/bin/signet",
						active: false,
					},
				],
			}),
		).toEqual({ kind: "native", executablePath: "/Users/test/.local/bin/signet" });
	});

	it("pins install command to targetVersion when provided", () => {
		expect(UPDATE_INSTALL_SRC).toContain("const installPackage = `${settings.packageName}@${version}`");
		expect(UPDATE_SYSTEM_SRC).toContain("detectSignetInstallations()");
	});

	it("verifies installed package version after exit code 0", () => {
		expect(UPDATE_SYSTEM_SRC).toContain("verifyExecutableVersion(");
		expect(UPDATE_SYSTEM_SRC).toContain("activeExecutablePath");
	});

	it("syncs the managed Signet source checkout after a successful update", async () => {
		const workspaceDir = join(tmpdir(), `signet-update-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const calls: string[] = [];
		initUpdateSystem("0.78.0", workspaceDir);

		const result = await finalizeSuccessfulUpdateInstall(
			"0.78.1",
			"installed ok",
			{
				installMethod: "native",
				activeExecutablePath: "/home/test/.local/bin/signet",
			},
			{
				syncWorkspaceSourceRepoAsync: async (dir, options) => {
					calls.push(`${dir}:${options?.localChanges ?? "skip"}`);
					return {
						status: "current",
						path: join(dir, "signetai"),
						message: "Signet source checkout is already current",
						branch: "main",
						defaultBranch: "main",
					};
				},
				updateDesktopInstallAfterUpdate: async () => ({
					status: "skipped",
					message: "Signet desktop app is not installed",
				}),
			},
		);

		expect(calls).toEqual([`${workspaceDir}:stash`]);
		expect(result).toEqual({
			success: true,
			message: "Update installed. Restart daemon to apply.",
			output: "installed ok",
			installedVersion: "0.78.1",
			restartRequired: true,
			installMethod: "native",
			activeExecutablePath: "/home/test/.local/bin/signet",
			activeExecutableVerified: true,
			observedVersion: "0.78.1",
			desktopUpdate: {
				status: "skipped",
				message: "Signet desktop app is not installed",
			},
		});
		expect(getUpdateState().pendingRestartVersion).toBe("0.78.1");
	});

	it("reports the source stash restore command after a successful update", async () => {
		const workspaceDir = join(tmpdir(), `signet-update-stash-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const repoPath = join(workspaceDir, "signetai");
		const stashRef = "0123456789abcdef0123456789abcdef01234567";
		initUpdateSystem("0.78.0", workspaceDir);

		const result = await finalizeSuccessfulUpdateInstall(
			"0.78.1",
			"installed ok",
			{
				installMethod: "native",
				activeExecutablePath: "/home/test/.local/bin/signet",
			},
			{
				syncWorkspaceSourceRepoAsync: async () => ({
					status: "pulled",
					path: repoPath,
					message: `pulled latest Signet source checkout; local changes were preserved in stash ${stashRef}`,
					branch: "main",
					defaultBranch: "main",
					localChanges: "stashed",
					stashRef,
				}),
				updateDesktopInstallAfterUpdate: async () => ({
					status: "skipped",
					message: "Signet desktop app is not installed",
				}),
			},
		);

		expect(result.message).toContain(`Restore with: git -C "${repoPath}" stash apply ${stashRef}`);
	});

	it("fires the onUpgraded lifecycle hook with (from, to) on success (issue #1026 Phase 2)", async () => {
		const workspaceDir = join(tmpdir(), `signet-update-upgraded-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		initUpdateSystem("0.78.0", workspaceDir);

		const upgrades: Array<{ from: string; to: string }> = [];
		const result = await finalizeSuccessfulUpdateInstall(
			"0.78.1",
			"installed ok",
			{
				installMethod: "native",
				activeExecutablePath: "/home/test/.local/bin/signet",
			},
			{
				syncWorkspaceSourceRepoAsync: async (dir) => ({
					status: "current",
					path: join(dir, "signetai"),
					message: "Signet source checkout is already current",
					branch: "main",
					defaultBranch: "main",
				}),
				updateDesktopInstallAfterUpdate: async () => ({
					status: "skipped",
					message: "Signet desktop app is not installed",
				}),
				onUpgraded: (from, to) => {
					upgrades.push({ from, to });
				},
			},
		);

		expect(result.success).toBe(true);
		expect(upgrades).toEqual([{ from: "0.78.0", to: "0.78.1" }]);
	});

	it("attempts managed desktop update after source checkout sync", async () => {
		const workspaceDir = join(tmpdir(), `signet-update-desktop-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const calls: string[] = [];
		initUpdateSystem("0.78.0", workspaceDir);

		const result = await finalizeSuccessfulUpdateInstall(
			"0.78.1",
			"installed ok",
			{
				installMethod: "npm",
				activeExecutablePath: "/npm/native/signet",
			},
			{
				syncWorkspaceSourceRepoAsync: async (dir) => ({
					status: "pulled",
					path: join(dir, "signetai"),
					message: "fast-forwarded Signet source checkout",
					branch: "main",
					defaultBranch: "main",
				}),
				updateDesktopInstallAfterUpdate: async (repoSync, version, activeExecutablePath) => {
					calls.push(`${version}@${repoSync.path}:${activeExecutablePath}`);
					return {
						status: "updated",
						message: `Signet desktop app updated to v${version}.`,
					};
				},
			},
		);

		expect(calls).toEqual([`0.78.1@${join(workspaceDir, "signetai")}:/npm/native/signet`]);
		expect(result.success).toBe(true);
		if (!result.success) throw new Error(result.message);
		expect(result.desktopUpdate).toEqual({
			status: "updated",
			message: "Signet desktop app updated to v0.78.1.",
		});
	});
});

describe("update output", () => {
	it("removes credentials and link queries but keeps the failure readable", () => {
		const output = clipUpdateOutput(
			[
				"Signet desktop requires Bun 1.5.0 or newer; found 1.4.2",
				"error: GET https://bucket.example.com/pkg.tgz?X-Amz-Signature=abc123def456&X-Amz-Date=1 - 401",
				"error: GET https://user:hunter2secret@registry.example.com/pkg - 401",
				"NPM_TOKEN=npm_abcdefghijklmnopqrstuvwxyz0123456789",
			].join("\n"),
		);
		expect(output).toContain("Signet desktop requires Bun 1.5.0 or newer; found 1.4.2");
		expect(output).toContain("https://bucket.example.com/pkg.tgz?[redacted credential] - 401");
		expect(output).toContain("https://[redacted credential]@registry.example.com/pkg - 401");
		for (const secret of ["abc123def456", "hunter2secret", "npm_abcdefghij"]) expect(output).not.toContain(secret);
	});

	it("removes a credential that the length limit would cut in half", () => {
		const output = clipUpdateOutput(`https://bucket.example.com/pkg?sig=${"s3cret".repeat(20)}\n${"x".repeat(5_950)}`);
		expect(output).not.toContain("s3cret");
	});
});

describe("desktop update integration", () => {
	it("detects absent, managed, and unmanaged Linux desktop installs", () => {
		const home = "/home/tester";
		const launcher = join(home, ".local", "bin", "signet-desktop");
		const appImage = join(home, ".local", "share", "signet", "desktop", "Signet.AppImage");

		expect(
			detectDesktopInstall(home, {
				existsSync: () => false,
				readFileSync: () => "",
			}),
		).toMatchObject({ installed: false, managed: false });

		expect(
			detectDesktopInstall(home, {
				existsSync: (path) => path === launcher,
				readFileSync: () => "# signet-desktop managed launcher\n",
			}),
		).toMatchObject({ installed: true, managed: true });

		expect(
			detectDesktopInstall(home, {
				existsSync: (path) => path === appImage,
				readFileSync: () => "",
			}),
		).toMatchObject({
			installed: true,
			managed: false,
			reason: "Signet desktop AppImage exists without a managed launcher",
		});

		expect(
			detectDesktopInstall(home, {
				existsSync: (path) => path === launcher,
				readFileSync: () => "#!/usr/bin/env sh\nexec /custom/Signet.AppImage\n",
			}),
		).toMatchObject({ installed: true, managed: false });
	});

	it("only updates desktop from a current or fast-forwarded source checkout", () => {
		expect(canUpdateDesktopFromSourceSync("cloned")).toBe(true);
		expect(canUpdateDesktopFromSourceSync("pulled")).toBe(true);
		expect(canUpdateDesktopFromSourceSync("current")).toBe(true);
		expect(canUpdateDesktopFromSourceSync("fetched")).toBe(false);
		expect(canUpdateDesktopFromSourceSync("skipped")).toBe(false);
		expect(canUpdateDesktopFromSourceSync("error")).toBe(false);
	});

	it("runs the installed Signet CLI desktop installer for managed installs", async () => {
		const home = "/home/tester";
		const repo = "/workspace/signetai";
		const launcher = join(home, ".local", "bin", "signet-desktop");
		const signetBin = join("/pkg", "bin", "signet.js");
		const calls: string[] = [];
		initUpdateSystem("0.78.0", "/workspace");

		const result = await updateDesktopInstallAfterUpdate(
			{
				status: "pulled",
				path: repo,
				message: "fast-forwarded Signet source checkout",
				branch: "main",
				defaultBranch: "main",
			},
			"0.78.1",
			{
				home,
				env: { SIGNET_DAEMON_ENTRYPOINT: "1" },
				execPath: "/usr/bin/node",
				existsSync: (path) => path === launcher || path === signetBin,
				readFileSync: () => "# signet-desktop managed launcher\n",
				resolvePrimaryPackageManager: () => ({
					family: "bun",
					source: "fallback",
					reason: "test",
					available: { bun: true, npm: false, pnpm: false, yarn: false },
				}),
				resolveGlobalPackagePath: () => "/pkg",
				runCommand: async (command, args, options) => {
					expect(options.env.SIGNET_DAEMON_ENTRYPOINT).toBeUndefined();
					calls.push(`${command} ${args.join(" ")} @ ${options.cwd}`);
					return { exitCode: 0, stdout: "desktop installed", stderr: "", timedOut: false };
				},
			},
		);

		expect(result).toEqual({
			status: "updated",
			message: "Signet desktop app updated to v0.78.1.",
			output: "desktop installed",
		});
		expect(calls).toEqual([`/usr/bin/node ${signetBin} desktop install --repo ${repo} @ ${repo}`]);
	});

	it("skips desktop update when the source checkout was not fast-forwarded", async () => {
		const calls: string[] = [];
		const result = await updateDesktopInstallAfterUpdate(
			{
				status: "fetched",
				path: "/workspace/signetai",
				message: "skipped pull because the working tree has local changes",
				branch: "main",
				defaultBranch: "main",
			},
			"0.78.1",
			{
				home: "/home/tester",
				existsSync: () => true,
				readFileSync: () => "# signet-desktop managed launcher\n",
				runCommand: async () => {
					calls.push("ran");
					return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
				},
			},
		);

		expect(result.status).toBe("skipped");
		expect(result.message).toContain("source checkout sync status was 'fetched'");
		expect(calls).toEqual([]);
	});
});

describe("active executable update targeting", () => {
	const version = "0.78.1";
	const activeNative = "/home/test/.local/bin/signet";

	function manifestFor(
		binary: Buffer,
		sha256?: string,
		components: Record<string, { url: string; sha256: string; size: number }> = {},
		platformKey = "linux-x64",
	): string {
		const assetName = platformKey === "win32-x64" ? "signet-win32-x64.exe" : `signet-${platformKey}`;
		return JSON.stringify({
			schemaVersion: 1,
			version,
			assets: [
				{
					name: assetName,
					platform: platformKey,
					sha256: sha256 ?? createHash("sha256").update(binary).digest("hex"),
					size: binary.length,
				},
			],
			components,
		});
	}

	function successResult(installMethod: "native" | "bun", activeExecutablePath: string) {
		return {
			success: true as const,
			message: "Update installed. Restart daemon to apply.",
			installedVersion: version,
			restartRequired: true,
			installMethod,
			activeExecutablePath,
			activeExecutableVerified: true as const,
			observedVersion: version,
		};
	}

	it("updates a direct native target without invoking npm", async () => {
		const binary = Buffer.from("fake-native-binary");
		const temp = mkdtempSync(join(tmpdir(), "signet-native-update-test-"));
		const commands: string[] = [];
		initUpdateSystem("0.78.0", temp);

		const result = await runUpdate(version, {
			detectInstallations: () => ({
				target: {
					kind: "native",
					executablePath: activeNative,
				},
				installations: [
					{
						method: "native",
						executablePath: activeNative,
						active: true,
					},
					{
						method: "npm",
						executablePath: "/home/test/.npm-global/bin/signet",
						packagePath: "/home/test/.npm-global/lib/node_modules/signetai",
						active: false,
						removalCommand: "rm -f -- '/home/test/.npm-global/bin/signet'",
					},
				],
				inactive: [],
			}),
			platform: "linux",
			arch: "x64",
			downloadBase: "https://release.test/v0.78.1",
			env: {
				SIGNET_DAEMON_ENTRYPOINT: "1",
				SIGNET_VERSION: "0.78.0",
				SIGNET_DOWNLOAD_BASE: "https://release.test/v0.78.1",
			},
			createTempDir: async () => temp,
			fetch: (async (input) => {
				const url = String(input);
				if (url.endsWith("/native-manifest.json")) {
					return new Response(manifestFor(binary));
				}
				if (url.endsWith("/signet-linux-x64")) {
					return new Response(binary);
				}
				return new Response("not found", { status: 404 });
			}) as typeof fetch,
			runCommand: async (command, args, options) => {
				expect(options.env?.SIGNET_DAEMON_ENTRYPOINT).toBeUndefined();
				expect(options.env?.SIGNET_VERSION).toBeUndefined();
				commands.push(`${command} ${args.join(" ")}`);
				if (args[0] === "--version") {
					return {
						exitCode: 0,
						stdout: `${version}\n`,
						stderr: "",
						timedOut: false,
					};
				}
				return {
					exitCode: 0,
					stdout: "installed",
					stderr: "",
					timedOut: false,
				};
			},
			finalizeSuccessfulUpdate: async (installedVersion, _output, metadata) => {
				expect(installedVersion).toBe(version);
				expect(metadata).toEqual({
					installMethod: "native",
					activeExecutablePath: activeNative,
				});
				return successResult("native", activeNative);
			},
		});

		expect(result.success).toBe(true);
		expect(commands.some((command) => command.startsWith("npm "))).toBe(false);
		expect(commands.at(-1)).toBe(`${activeNative} --version`);
		expect(
			commands.some((command) => command.includes(`install --bin-dir ${posix.join("/home/test/.local/bin")} --force`)),
		).toBe(true);
		expect(existsSync(temp)).toBe(false);
	});

	it("refreshes the Bun JavaScript daemon bundle when the active runtime is bun-js", async () => {
		const binary = Buffer.from("fake-native-binary");
		const daemonJs = Buffer.from("fake-daemon-js-archive");
		const daemonJsName = "signet-daemon-js-0.78.1.tar.gz";
		const daemonJsSha256 = createHash("sha256").update(daemonJs).digest("hex");
		const temp = mkdtempSync(join(tmpdir(), "signet-bun-js-update-test-"));
		let installArgs: readonly string[] = [];
		initUpdateSystem("0.78.0", temp);

		try {
			const result = await runUpdate(version, {
				detectInstallations: () => ({
					target: { kind: "native", executablePath: activeNative },
					installations: [],
					inactive: [],
				}),
				platform: "linux",
				arch: "x64",
				env: { SIGNET_DAEMON_RUNTIME: "bun-js" },
				downloadBase: "https://release.test/v0.78.1",
				createTempDir: async () => temp,
				fetch: (async (input) => {
					const url = String(input);
					if (url.endsWith("/native-manifest.json")) {
						return new Response(
							manifestFor(binary, undefined, {
								daemonJs: { url: daemonJsName, sha256: daemonJsSha256, size: daemonJs.length },
							}),
						);
					}
					if (url.endsWith("/signet-linux-x64")) return new Response(binary);
					if (url.endsWith(`/${daemonJsName}`)) return new Response(daemonJs);
					return new Response("not found", { status: 404 });
				}) as typeof fetch,
				runCommand: async (_command, args) => {
					if (args[0] === "--version") {
						return { exitCode: 0, stdout: `${version}\n`, stderr: "", timedOut: false };
					}
					installArgs = args;
					const assetIndex = args.indexOf("--daemon-js-assets");
					expect(assetIndex).toBeGreaterThanOrEqual(0);
					expect(readFileSync(args[assetIndex + 1])).toEqual(daemonJs);
					return { exitCode: 0, stdout: "installed", stderr: "", timedOut: false };
				},
				finalizeSuccessfulUpdate: async (installedVersion, _output, metadata) => {
					expect(installedVersion).toBe(version);
					expect(metadata.installMethod).toBe("native");
					return successResult("native", activeNative);
				},
			});

			expect(result.success).toBe(true);
			expect(installArgs).toContain("--daemon-js-assets");
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it.each([
		["the requested", "0.78.1", "0.78.1"],
		["the released", undefined, "0.78.2"],
	])("installs %s version with the package manager that owns the active executable", async (_name, target, version) => {
		const activeExecutable = "/home/test/.bun/install/global/node_modules/signetai/native/signet";
		const commands: string[] = [];
		const temp = mkdtempSync(join(tmpdir(), "signet-bun-update-test-"));
		initUpdateSystem("0.78.0", temp);
		const realFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(async () => Response.json({ version: ` v${version} ` }), {
			preconnect: realFetch.preconnect,
		});
		try {
			const result = await runUpdate(target, {
				detectInstallations: () => ({
					target: {
						kind: "package-manager",
						family: "bun",
						executablePath: activeExecutable,
					},
					installations: [],
					inactive: [],
				}),
				runCommand: async (command, args) => {
					commands.push(`${command} ${args.join(" ")}`);
					return args[0] === "--version"
						? {
								exitCode: 0,
								stdout: `${version}\n`,
								stderr: "",
								timedOut: false,
							}
						: {
								exitCode: 0,
								stdout: "installed",
								stderr: "",
								timedOut: false,
							};
				},
				finalizeSuccessfulUpdate: async () => successResult("bun", activeExecutable),
			});

			expect(result.success).toBe(true);
			expect(commands[0]).toBe(`bun add -g signetai@${version}`);
			expect(commands[1]).toBe(`${activeExecutable} --version`);
			expect(commands.some((command) => command.startsWith("npm "))).toBe(false);
		} finally {
			globalThis.fetch = realFetch;
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("does not mark the active executable verified when it reports another version", async () => {
		const activeExecutable = "/home/test/.bun/install/global/node_modules/signetai/native/signet";
		const temp = mkdtempSync(join(tmpdir(), "signet-version-mismatch-test-"));
		initUpdateSystem("0.78.0", temp);
		const pendingVersionBeforeAttempt = getUpdateState().pendingRestartVersion;
		try {
			const result = await runUpdate(version, {
				detectInstallations: () => ({
					target: {
						kind: "package-manager",
						family: "bun",
						executablePath: activeExecutable,
					},
					installations: [],
					inactive: [],
				}),
				runCommand: async (_command, args) =>
					args[0] === "--version"
						? {
								exitCode: 0,
								stdout: "0.78.0\n",
								stderr: "",
								timedOut: false,
							}
						: {
								exitCode: 0,
								stdout: "installed",
								stderr: "",
								timedOut: false,
							},
			});

			expect(result).toMatchObject({
				success: false,
				errorCode: "verification_failed",
				activeExecutableVerified: false,
				observedVersion: "0.78.0",
			});
			expect(getUpdateState().pendingRestartVersion).toBe(pendingVersionBeforeAttempt);
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("rejects a checksum mismatch before running the downloaded binary", async () => {
		const binary = Buffer.from("tampered-native-binary");
		const temp = mkdtempSync(join(tmpdir(), "signet-bad-sha-update-test-"));
		const commands: string[] = [];
		initUpdateSystem("0.78.0", temp);

		const result = await runUpdate(version, {
			detectInstallations: () => ({
				target: {
					kind: "native",
					executablePath: activeNative,
				},
				installations: [],
				inactive: [],
			}),
			platform: "linux",
			arch: "x64",
			downloadBase: "https://release.test/v0.78.1",
			createTempDir: async () => temp,
			fetch: (async (input) =>
				String(input).endsWith("/native-manifest.json")
					? new Response(manifestFor(binary, "0".repeat(64)))
					: new Response(binary)) as typeof fetch,
			runCommand: async (command, args) => {
				commands.push(`${command} ${args.join(" ")}`);
				return {
					exitCode: 0,
					stdout: "",
					stderr: "",
					timedOut: false,
				};
			},
		});

		expect(result).toMatchObject({
			success: false,
			errorCode: "checksum_mismatch",
			activeExecutableVerified: false,
		});
		expect(commands).toEqual([]);
		rmSync(temp, { recursive: true, force: true });
	});

	it("keeps the active binary when a download is interrupted", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-interrupted-update-test-"));
		const simulatedPlatform = process.platform === "win32" ? "win32" : "linux";
		const platformKey = simulatedPlatform === "win32" ? "win32-x64" : "linux-x64";
		const activeExecutable = join(root, "bin", simulatedPlatform === "win32" ? "signet.exe" : "signet");
		const expectedBinary = Buffer.from("complete-native-binary");
		mkdirSync(join(root, "bin"), { recursive: true });
		writeFileSync(activeExecutable, "old-native-binary");
		initUpdateSystem("0.78.0", root);

		try {
			const result = await runUpdate(version, {
				detectInstallations: () => ({
					target: {
						kind: "native",
						executablePath: activeExecutable,
					},
					installations: [],
					inactive: [],
				}),
				platform: simulatedPlatform,
				arch: "x64",
				downloadBase: "https://release.test/v0.78.1",
				fetch: (async (input) => {
					if (String(input).endsWith("/native-manifest.json")) {
						return new Response(manifestFor(expectedBinary, undefined, {}, platformKey));
					}
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(new TextEncoder().encode("partial"));
								controller.error(new Error("connection reset"));
							},
						}),
					);
				}) as typeof fetch,
			});

			expect(result).toMatchObject({
				success: false,
				errorCode: "download_failed",
				activeExecutableVerified: false,
			});
			expect(readFileSync(activeExecutable, "utf8")).toBe("old-native-binary");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("installs and verifies a downloaded native binary through the active path", async () => {
		if (process.platform === "win32") return;

		const root = mkdtempSync(join(tmpdir(), "signet-native-update-e2e-"));
		const activeExecutable = join(root, "bin", "signet");
		const newBinary = Buffer.from(`#!/bin/sh
set -eu
if [ "\${1:-}" = "install" ]; then
	shift
	bin_dir=""
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--bin-dir) bin_dir="$2"; shift 2 ;;
			--force) shift ;;
			*) shift ;;
		esac
	done
	cp "$0" "$bin_dir/.signet-update-test"
	chmod +x "$bin_dir/.signet-update-test"
	mv "$bin_dir/.signet-update-test" "$bin_dir/signet"
	exit 0
fi
if [ "\${1:-}" = "--version" ]; then
	echo "${version}"
	exit 0
fi
exit 1
`);
		mkdirSync(join(root, "bin"), { recursive: true });
		writeFileSync(activeExecutable, '#!/bin/sh\n[ "${1:-}" = "--version" ] && echo 0.78.0\n');
		chmodSync(activeExecutable, 0o755);
		initUpdateSystem("0.78.0", root);

		try {
			const result = await runUpdate(version, {
				detectInstallations: () => ({
					target: {
						kind: "native",
						executablePath: activeExecutable,
					},
					installations: [],
					inactive: [],
				}),
				platform: "linux",
				arch: "x64",
				downloadBase: "https://release.test/v0.78.1",
				fetch: (async (input) =>
					String(input).endsWith("/native-manifest.json")
						? new Response(manifestFor(newBinary))
						: new Response(newBinary)) as typeof fetch,
				finalizeSuccessfulUpdate: async () => successResult("native", activeExecutable),
			});

			expect(result).toMatchObject({
				success: true,
				activeExecutablePath: activeExecutable,
				activeExecutableVerified: true,
				observedVersion: version,
			});
			const observed = spawnSync(activeExecutable, ["--version"], {
				encoding: "utf8",
			});
			expect(observed.status).toBe(0);
			expect(observed.stdout.trim()).toBe(version);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("native update validation", () => {
	it("requires the manifest version, platform, checksum, and bounded size", () => {
		const binary = Buffer.from("binary");
		const sha256 = createHash("sha256").update(binary).digest("hex");
		const valid = JSON.stringify({
			schemaVersion: 1,
			version: "1.2.3",
			assets: [
				{
					name: "signet-darwin-arm64",
					platform: "darwin-arm64",
					sha256,
					size: binary.length,
				},
			],
			components: {},
		});

		expect(parseNativeReleaseManifest(valid, "1.2.3", "darwin-arm64")).toMatchObject({
			version: "1.2.3",
			asset: {
				name: "signet-darwin-arm64",
				sha256,
				size: binary.length,
			},
		});
		expect(() => parseNativeReleaseManifest(valid, "1.2.4", "darwin-arm64")).toThrow("version does not match");
	});

	it("accepts binaries above 256 MiB and names an oversized entry", () => {
		const sha256 = "a".repeat(64);
		const manifest = (size: number) =>
			JSON.stringify({
				schemaVersion: 1,
				version: "1.2.3",
				assets: [{ name: "signet-linux-x64", platform: "linux-x64", sha256, size }],
			});
		expect(parseNativeReleaseManifest(manifest(270_124_512), "1.2.3", "linux-x64").asset.size).toBe(270_124_512);
		expect(() => parseNativeReleaseManifest(manifest(NATIVE_BINARY_MAX_BYTES + 1), "1.2.3", "linux-x64")).toThrow(
			`linux-x64 asset entry is ${NATIVE_BINARY_MAX_BYTES + 1} bytes, above the ${NATIVE_BINARY_MAX_BYTES} byte limit`,
		);
	});

	it("verifies the exact version reported by the active path", async () => {
		expect(parseExecutableVersion("v1.2.3\n")).toBe("1.2.3");
		expect(parseExecutableVersion("1.2.3-rc.1+build.7\n")).toBe("1.2.3-rc.1+build.7");
		expect(parseExecutableVersion("Signet 1.2.3")).toBeNull();
		for (const invalid of ["01.2.3", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+build..7"]) {
			expect(parseExecutableVersion(invalid)).toBeNull();
		}

		const mismatch = await verifyExecutableVersion("/home/test/.local/bin/signet", "1.2.3", {
			runCommand: async () => ({
				exitCode: 0,
				stdout: "1.2.2\n",
				stderr: "",
				timedOut: false,
			}),
		});
		expect(mismatch).toMatchObject({ ok: false, observedVersion: "1.2.2" });
		if (!mismatch.ok) {
			expect(mismatch.message).toContain("is 1.2.2, expected 1.2.3");
		}
	});

	it("does not let the current daemon version override the installed binary version", async () => {
		const verification = await verifyExecutableVersion("/home/test/.local/bin/signet", "1.2.3", {
			env: {
				signet_daemon_entrypoint: "1",
				Signet_Version: "1.2.2",
				SIGNET_DOWNLOAD_BASE: "https://release.test/v1.2.3",
			},
			runCommand: async (_command, _args, options) => {
				expect(
					Object.keys(options.env ?? {}).some((key) =>
						["SIGNET_DAEMON_ENTRYPOINT", "SIGNET_VERSION"].includes(key.toUpperCase()),
					),
				).toBe(false);
				expect(options.env?.SIGNET_DOWNLOAD_BASE).toBe("https://release.test/v1.2.3");
				return {
					exitCode: 0,
					stdout: "1.2.3\n",
					stderr: "",
					timedOut: false,
				};
			},
		});

		expect(verification).toEqual({ ok: true, installedVersion: "1.2.3" });
	});

	it("retries transient Windows launch failures within one timeout budget", async () => {
		let attempts = 0;
		let clock = 1_000;
		const commandTimeouts: number[] = [];
		const verification = await verifyExecutableVersion("C:\\Signet\\signet.exe", "1.2.3", {
			platform: "win32",
			timeoutMs: 1_000,
			now: () => clock,
			wait: async (delayMs) => {
				clock += delayMs;
			},
			runCommand: async (_command, _args, options) => {
				attempts += 1;
				commandTimeouts.push(options.timeoutMs);
				clock += 100;
				return attempts < 3
					? {
							exitCode: null,
							stdout: "",
							stderr: "",
							errorMessage: "EPERM: executable is temporarily locked",
							timedOut: false,
						}
					: {
							exitCode: 0,
							stdout: "1.2.3\n",
							stderr: "",
							timedOut: false,
						};
			},
		});

		expect(verification).toEqual({ ok: true, installedVersion: "1.2.3" });
		expect(attempts).toBe(3);
		expect(commandTimeouts).toEqual([1_000, 650, 300]);
	});

	it("reports uncertain Windows install state after bounded verification failures", async () => {
		let attempts = 0;
		const verification = await verifyExecutableVersion("C:\\Signet\\signet.exe", "1.2.3", {
			platform: "win32",
			wait: async () => {},
			runCommand: async () => {
				attempts += 1;
				return {
					exitCode: null,
					stdout: "",
					stderr: "",
					errorMessage: "EPERM: executable is temporarily locked",
					timedOut: false,
				};
			},
		});

		expect(attempts).toBe(3);
		expect(verification.ok).toBe(false);
		if (!verification.ok) {
			expect(verification.message).toContain("after 3 attempts");
			expect(verification.message).toContain("replacement may already have succeeded");
			expect(verification.message).toContain("stop or restart the daemon");
		}
	});

	it("does not retry on POSIX or after a valid version mismatch", async () => {
		let posixAttempts = 0;
		const posixFailure = await verifyExecutableVersion("/home/test/.local/bin/signet", "1.2.3", {
			platform: "linux",
			runCommand: async () => {
				posixAttempts += 1;
				return {
					exitCode: null,
					stdout: "",
					stderr: "",
					errorMessage: "EACCES",
					timedOut: false,
				};
			},
		});
		expect(posixAttempts).toBe(1);
		expect(posixFailure.ok).toBe(false);

		let windowsMismatchAttempts = 0;
		const windowsMismatch = await verifyExecutableVersion("C:\\Signet\\signet.exe", "1.2.3", {
			platform: "win32",
			wait: async () => {},
			runCommand: async () => {
				windowsMismatchAttempts += 1;
				return {
					exitCode: 0,
					stdout: "1.2.2\n",
					stderr: "",
					timedOut: false,
				};
			},
		});
		expect(windowsMismatchAttempts).toBe(1);
		expect(windowsMismatch).toMatchObject({ ok: false, observedVersion: "1.2.2" });
	});
});

describe.skipIf(process.platform === "win32")("restart after an automatic update (#2639)", () => {
	const run = (scenario: string): unknown => {
		const root = mkdtempSync(join(tmpdir(), "signet-auto-update-"));
		const active = join(root, "bin", "signet");
		mkdirSync(join(root, "bin"));
		writeFileSync(active, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
		writeFileSync(join(root, "agent.yaml"), "updates:\n  auto_install: true\n  channel: nightly\n");
		const script = `
			import { createHash } from "node:crypto";
			process.execPath = ${JSON.stringify(active)};
			let release = "1.1.0";
			let lookup = true;
			let broken = false;
			let reported = null;
			const binary = () => Buffer.from('#!/bin/sh\\nif [ "$1" = install ]; then cp "$0" "$3/signet.new" && mv "$3/signet.new" "$3/signet"; else echo ' + (reported ?? release) + '; fi\\n');
			const platform = process.platform + "-" + process.arch;
			const manifest = () => ({ schemaVersion: 1, version: release, assets: [{ name: "signet-" + platform, platform, size: binary().length, sha256: broken ? "0".repeat(64) : createHash("sha256").update(binary()).digest("hex") }] });
			const result = { downloads: 0, restarts: [] };
			globalThis.fetch = async (input) => {
				const url = String(input);
				if (!lookup) throw new Error("offline");
				if (url.includes("registry.npmjs.org")) return Response.json({ version: release });
				if (url.endsWith("native-manifest.json")) return Response.json(manifest());
				result.downloads += 1;
				return new Response(binary());
			};
			let tick;
			globalThis.setInterval = (callback) => { tick = callback; return { unref() {} }; };
			globalThis.clearInterval = () => {};
			const update = await import(${JSON.stringify(join(__dirname, "system.ts"))});
			let refusal = "agent.yaml: invalid YAML syntax";
			update.initUpdateSystem("1.0.0", ${JSON.stringify(root)}, async () => {
				result.restarts.push(refusal ?? "accepted");
				await Bun.sleep(20);
				if (refusal) throw new Error(refusal);
			});
			const idle = async () => { do await Bun.sleep(10); while (update.getUpdateState().checkInProgress); };
			${scenario}
			console.log(JSON.stringify(result));
			process.exit(0);
		`;
		try {
			const child = spawnSync(process.execPath, ["--eval", script], {
				encoding: "utf8",
				timeout: 20_000,
				env: { ...process.env, HOME: root, PATH: `${join(root, "bin")}:/usr/bin:/bin`, SIGNET_DIR: "" },
			});
			return JSON.parse(child.stdout.trim().split("\n").at(-1) || JSON.stringify(child.stderr));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};

	it("starts the installed version once after a refusal, without a second install", () => {
		expect(
			run(`
				update.startUpdateTimer();
				await idle();
				result.refused = update.getUpdateState();
				tick(); tick();
				await idle();
				refusal = null;
				tick(); tick();
				await idle();
				result.executable = update.pendingRestartExecutable?.();
				result.accepted = update.getUpdateState();
			`),
		).toMatchObject({
			downloads: 1,
			restarts: ["agent.yaml: invalid YAML syntax", "agent.yaml: invalid YAML syntax", "accepted"],
			executable: expect.stringMatching(/\/bin\/signet$/),
			refused: {
				pendingRestartVersion: "1.1.0",
				lastAutoUpdateError: "agent.yaml: invalid YAML syntax",
				timerActive: true,
			},
			accepted: { lastAutoUpdateError: null, timerActive: true },
		});
	}, 30_000);

	it("keeps retrying without a release lookup, and installs a newer release that comes out meanwhile", () => {
		expect(
			run(`
				update.startUpdateTimer();
				await idle();
				lookup = false;
				tick();
				await idle();
				result.offline = { downloads: result.downloads, restarts: result.restarts.length };
				lookup = true;
				release = "2.0.0";
				tick();
				await idle();
				result.major = { downloads: result.downloads, restarts: result.restarts.length };
				release = "1.2.0";
				broken = true;
				tick();
				await idle();
				result.broken = { restarts: result.restarts.length, pending: update.getUpdateState().pendingRestartVersion };
				broken = false;
				refusal = null;
				reported = "1.2.1";
				tick();
				await idle();
				result.replaced = { restarts: result.restarts.length, error: update.getUpdateState().lastAutoUpdateError };
				reported = null;
				tick();
				await idle();
				result.state = update.getUpdateState();
			`),
		).toMatchObject({
			offline: { downloads: 1, restarts: 2 },
			major: { downloads: 1, restarts: 3 },
			broken: { restarts: 4, pending: "1.1.0" },
			replaced: { restarts: 4, error: expect.stringContaining("1.2.1") },
			restarts: { length: 5, 4: "accepted" },
			state: { pendingRestartVersion: "1.2.0", lastAutoUpdateError: null },
		});
	}, 30_000);

	it("tries again when an accepted restart does not happen", () => {
		expect(
			run(`
				refusal = null;
				update.startUpdateTimer();
				await idle();
				tick();
				await idle();
			`),
		).toMatchObject({ downloads: 1, restarts: ["accepted", "accepted"] });
	}, 30_000);

	it("refuses an install while an installed update starts, and leaves a later manual install staged", () => {
		expect(
			run(`
				update.startUpdateTimer();
				await idle();
				tick();
				while (result.restarts.length < 2) await Bun.sleep(1);
				result.during = await update.runUpdate("1.1.0");
				await idle();
				refusal = null;
				tick();
				result.manual = await update.runUpdate("1.1.0");
				await idle();
				tick();
				await idle();
			`),
		).toMatchObject({
			downloads: 2,
			restarts: ["agent.yaml: invalid YAML syntax", "agent.yaml: invalid YAML syntax"],
			during: { success: false, errorCode: "update_in_progress" },
			manual: { success: true, restartRequired: true },
		});
	}, 30_000);

	it("reports an installed update that nothing can start", () => {
		expect(
			run(`
				update.initUpdateSystem("1.0.0", process.env.HOME);
				update.startUpdateTimer();
				await idle();
				result.state = update.getUpdateState();
			`),
		).toMatchObject({
			restarts: [],
			state: {
				pendingRestartVersion: "1.1.0",
				lastAutoUpdateError: "This process cannot restart the daemon",
				timerActive: true,
			},
		});
	}, 30_000);

	it("leaves a manual install staged", () => {
		expect(
			run(`
				refusal = null;
				result.installed = await update.runUpdate("1.1.0");
				update.startUpdateTimer();
				await idle();
				tick();
				await idle();
			`),
		).toMatchObject({ downloads: 1, restarts: [], installed: { success: true, restartRequired: true } });
	}, 30_000);
});

describe("Bug 4: log level for disabled auto-updates", () => {
	it("uses logger.info (not debug) when auto-updates disabled", () => {
		const timerBody = mustMatch(UPDATE_SYSTEM_SRC, /export function startUpdateTimer[\s\S]*?^}/m);
		expect(timerBody).not.toContain('logger.debug("system", "Auto-update disabled"');
		expect(timerBody).toContain("updateLogger.info");
		expect(timerBody).toContain("signet update enable");
	});
});

describe("version parsing helpers", () => {
	it("normalizeTargetVersion strips leading v and validates format", () => {
		expect(normalizeTargetVersion("1.2.3")).toBe("1.2.3");
		expect(normalizeTargetVersion("v1.2.3")).toBe("1.2.3");
		expect(normalizeTargetVersion("V2.0.0-rc.1+build.7")).toBe("2.0.0-rc.1+build.7");
		expect(normalizeTargetVersion("latest")).toBeNull();
		expect(normalizeTargetVersion("1.2.x")).toBeNull();
		expect(normalizeTargetVersion("")).toBeNull();
		expect(normalizeTargetVersion("   ")).toBeNull();
		expect(normalizeTargetVersion("--1.2.3")).toBeNull();
		expect(normalizeTargetVersion("1.2.3 bad")).toBeNull();
		expect(normalizeTargetVersion("01.2.3")).toBeNull();
		expect(normalizeTargetVersion("1.2.3-01")).toBeNull();
		expect(normalizeTargetVersion("1.2.3-alpha..1")).toBeNull();
		expect(normalizeTargetVersion("1.2.3+build..7")).toBeNull();
	});
});

describe("rate-limited update check", () => {
	async function check(status: number, npm: Response) {
		const dir = mkdtempSync(join(tmpdir(), "signet-rate-limit-"));
		const realFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			async (input: string | URL | Request) =>
				String(input).startsWith("https://api.github.com/") ? new Response("", { status }) : npm,
			{ preconnect: realFetch.preconnect },
		);
		try {
			initUpdateSystem("1.0.0", dir);
			return await checkForUpdates();
		} finally {
			globalThis.fetch = realFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it.each([403, 429])("says to try again later and recommends no token (%i)", async (status) => {
		const result = await check(status, new Response("", { status: 503 }));
		const message = categorizeUpdateError(result.checkError ?? "");

		expect(message).toContain("rate limit. Try again later.");
		expect(message).not.toContain("TOKEN");
	});

	it.each(["1.0.429", "1.3.0-429", "1.3.0+403"])("leaves an install error for version %s alone", (version) => {
		const message = `Expected ${version} but the executable reports 1.0.0`;
		expect(categorizeUpdateError(message)).toBe(message);
	});

	it("reports no error when the npm fallback answers", async () => {
		const result = await check(403, Response.json({ version: "2.0.0" }));

		expect(result.checkError).toBeUndefined();
		expect(result.latestVersion).toBe("2.0.0");
	});
});

describe("config helpers", () => {
	it("parseBooleanFlag handles all cases", () => {
		expect(parseBooleanFlag(true)).toBe(true);
		expect(parseBooleanFlag(false)).toBe(false);
		expect(parseBooleanFlag("true")).toBe(true);
		expect(parseBooleanFlag("false")).toBe(false);
		expect(parseBooleanFlag("maybe")).toBeNull();
		expect(parseBooleanFlag(42)).toBeNull();
	});

	it("parseUpdateInterval enforces bounds", () => {
		expect(parseUpdateInterval(MIN_UPDATE_INTERVAL_SECONDS)).toBe(MIN_UPDATE_INTERVAL_SECONDS);
		expect(parseUpdateInterval(MAX_UPDATE_INTERVAL_SECONDS)).toBe(MAX_UPDATE_INTERVAL_SECONDS);
		expect(parseUpdateInterval(100)).toBeNull();
		expect(parseUpdateInterval(999999999)).toBeNull();
		expect(parseUpdateInterval("not a number")).toBeNull();
	});

	it("parseUpdateChannel normalizes product channels and legacy npm aliases", () => {
		expect(parseUpdateChannel("stable")).toBe("stable");
		expect(parseUpdateChannel("latest")).toBe("stable");
		expect(parseUpdateChannel("nightly")).toBe("nightly");
		expect(parseUpdateChannel("next")).toBe("nightly");
		expect(parseUpdateChannel("canary")).toBeNull();
		expect(parseUpdateChannel(undefined)).toBeNull();
	});

	it("maps update channels to npm dist-tags", () => {
		expect(npmTagForUpdateChannel("stable")).toBe("latest");
		expect(npmTagForUpdateChannel("nightly")).toBe("next");
	});

	it("only queries GitHub latest for the stable channel", () => {
		expect(UPDATE_SYSTEM_SRC).toContain('if (updateConfig.channel === "stable")');
		expect(UPDATE_SYSTEM_SRC).toContain("fetchStableFromGitHub()");
		expect(UPDATE_SYSTEM_SRC).toContain("fetchLatestFromNpm(updateConfig.channel)");
	});

	it("categorizeUpdateError classifies known patterns", () => {
		expect(categorizeUpdateError("403 Forbidden")).toContain("rate limit");
		expect(categorizeUpdateError("ENOTFOUND")).toContain("internet");
		expect(categorizeUpdateError("EACCES")).toContain("Permission");
		expect(categorizeUpdateError("timeout")).toContain("timed out");
		expect(categorizeUpdateError("something else")).toBe("something else");
	});
});
