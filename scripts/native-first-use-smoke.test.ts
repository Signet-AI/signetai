import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { acquireSingleInstanceLock } from "../tests/support/legacy-startup-lock";
import { reservePort } from "../tests/support/reserve-port";

const root = join(import.meta.dir, "..");
const enabled = process.env.SIGNET_NATIVE_FIRST_USE_SMOKE === "1";
const CORE_SMOKE_DEADLINE_MS = 150_000;
let smokeHome: string | null = null;
let daemonChild: ChildProcess | null = null;
let stopStarted: (() => void) | null = null;

function nativeSmokeBinary(): string {
	const override = process.env.SIGNET_NATIVE_SMOKE_BINARY;
	if (override) return resolve(root, override);
	const key = `${process.platform}-${process.arch}`;
	return join(root, "dist", "native", key.startsWith("win32-") ? `signet-${key}.exe` : `signet-${key}`);
}

function smokeEnv(home: string, workspace: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		SIGNET_PATH: workspace,
		SIGNET_TELEMETRY_ENABLED: "false",
		SIGNET_TELEMETRY_OPTOUT: "1",
		NO_COLOR: "1",
	};
}

function run(binary: string, args: readonly string[], env: NodeJS.ProcessEnv, timeout: number): string {
	const result = spawnSync(binary, [...args], { env, encoding: "utf8", timeout });
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	if (result.error) throw new Error(`${binary} ${args.join(" ")} failed: ${result.error.message}\n${output}`);
	if (result.status !== 0) throw new Error(`${binary} ${args.join(" ")} exited ${result.status}\n${output}`);
	return output;
}

function parseJsonOutput(output: string): Record<string, unknown> {
	const start = output.indexOf("{");
	const end = output.lastIndexOf("}");
	if (start < 0 || end < start) throw new Error(`command did not return JSON:\n${output}`);
	const parsed: unknown = JSON.parse(output.slice(start, end + 1));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`command returned non-object JSON:\n${output}`);
	}
	return parsed as Record<string, unknown>;
}

async function waitForHealth(
	origin: string,
	child: ChildProcess,
	output: () => string,
	workspace: string,
): Promise<void> {
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) throw new Error(`native daemon exited ${child.exitCode}\n${output()}`);
		try {
			const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1_000) });
			if (response.ok) {
				const health: unknown = await response.json();
				if (
					typeof health === "object" &&
					health !== null &&
					Reflect.get(health, "pid") === child.pid &&
					Reflect.get(health, "agentsDir") === workspace
				)
					return;
			}
		} catch {}
		await Bun.sleep(100);
	}
	throw new Error(`native daemon did not become healthy\n${output()}`);
}

async function stopDaemonChild(): Promise<void> {
	const child = daemonChild;
	daemonChild = null;
	if (child === null || child.exitCode !== null) return;
	await new Promise<void>((resolveClose) => {
		let settled = false;
		const finish = (): void => {
			if (settled) return;
			settled = true;
			resolveClose();
		};
		child.once("close", finish);
		if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
		else child.kill("SIGTERM");
		setTimeout(() => {
			if (child.exitCode === null) child.kill("SIGKILL");
			finish();
		}, 5_000);
	});
}

async function removeSmokeHome(home: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (true) {
		try {
			rmSync(home, { recursive: true, force: true });
			return;
		} catch (error) {
			const busy = error instanceof Error && "code" in error && error.code === "EBUSY";
			if (!busy || Date.now() >= deadline) throw error;
		}
		await Bun.sleep(100);
	}
}

afterEach(async () => {
	const stop = stopStarted;
	stopStarted = null;
	stop?.();
	await stopDaemonChild();
	if (smokeHome === null) return;
	await removeSmokeHome(smokeHome);
	smokeHome = null;
}, 90_000);

describe("compiled native first use", () => {
	const smoke = enabled ? test : test.skip;

	smoke(
		"compiled core binding decodes its catalog without optional native codecs",
		() => {
			const deadline = Date.now() + CORE_SMOKE_DEADLINE_MS;
			const remaining = (): number => Math.max(1, deadline - Date.now());
			smokeHome = mkdtempSync(join(tmpdir(), "signet-native-core-"));
			const binding = join(root, "platform/core/binding");
			const suffix =
				process.platform === "linux"
					? `linux-${process.arch}-gnu`
					: process.platform === "win32"
						? `win32-${process.arch}-msvc`
						: `${process.platform}-${process.arch}`;
			const addon = join(binding, `signet-core.${suffix}.node`);
			const entry = join(smokeHome, "core-smoke.ts");
			const binary = join(smokeHome, process.platform === "win32" ? "core-smoke.exe" : "core-smoke");
			writeFileSync(
				entry,
				`const addons: string[] = [];
const dlopen = process.dlopen;
process.dlopen = (...args: Parameters<typeof process.dlopen>) => {
	addons.push(args[1]);
	return dlopen(...args);
};
const { native } = await import(${JSON.stringify(join(binding, "native.ts"))});
process.stdout.write("core-addon-loaded\\n");
let migrations = 0;
if (process.env.SIGNET_CORE_CATALOG_SMOKE === "1") {
	const binding = await import(${JSON.stringify(join(binding, "index.ts"))});
	migrations = binding.MIGRATIONS.length;
}
process.stdout.write(JSON.stringify({ schemaVersion: native.latestSchemaVersion(), migrations, addons }) + "\\n");
`,
			);
			run(process.execPath, ["build", "--compile", "--outfile", binary, entry], process.env, remaining());
			const env: NodeJS.ProcessEnv = {
				...smokeEnv(smokeHome, join(smokeHome, ".agents")),
				SIGNET_CORE_NATIVE_MODULE_PATH: addon,
			};
			delete env.MSGPACKR_NATIVE_ACCELERATION_DISABLED;
			const loaded = parseJsonOutput(run(binary, [], env, remaining()));
			expect(loaded.addons).toEqual([addon]);
			expect(loaded.schemaVersion).toBeGreaterThan(0);
			const decoded = parseJsonOutput(run(binary, [], { ...env, SIGNET_CORE_CATALOG_SMOKE: "1" }, remaining()));
			expect(decoded.schemaVersion).toBe(loaded.schemaVersion);
			expect(decoded.migrations).toBe(decoded.schemaVersion);
			expect(decoded.addons).toEqual([addon]);
		},
		CORE_SMOKE_DEADLINE_MS + 10_000,
	);

	smoke(
		"runs the native boundary checks and strict-verifies the macOS arm64 signature from the compiled artifact",
		() => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			if (process.platform === "darwin" && process.env.SIGNET_NATIVE_PLATFORM === "darwin-arm64") {
				run("codesign", ["--verify", "--strict", "--verbose=2", binary], process.env, 10_000);
			}
			smokeHome = mkdtempSync(join(tmpdir(), "signet-native-boundaries-"));
			const env = smokeEnv(smokeHome, join(smokeHome, ".agents"));
			const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
				packageManager: string;
			};
			const expectedBun = packageJson.packageManager.replace("bun@", "");
			const runtime = parseJsonOutput(run(binary, [], { ...env, SIGNET_RUNTIME_VERSION_SMOKE: "1" }, 10_000));
			expect(runtime).toMatchObject({ type: "runtime-version", bun: expectedBun });

			const source = parseJsonOutput(run(binary, [], { ...env, SIGNET_NATIVE_SOURCE_WORKER_SMOKE: "1" }, 30_000));
			expect(source).toMatchObject({
				type: "native-source-worker-smoke",
				rejected: ["source_item_too_large"],
				complete: true,
				failures: 30,
				cancelled: true,
			});
			expect(source.continued).toEqual([expect.stringContaining("b-ok.md")]);
			if (typeof source.fdDelta === "number") expect(source.fdDelta).toBeLessThanOrEqual(4);

			const keyringEnv: NodeJS.ProcessEnv = { ...env, SIGNET_KEYRING_HELPER_SMOKE: "1" };
			delete keyringEnv.DBUS_SESSION_BUS_ADDRESS;
			const keyring = parseJsonOutput(run(binary, [], keyringEnv, 10_000));
			expect(keyring.type).toBe("keyring-helper-smoke");
			expect(keyring.elapsedMs).toBeLessThan(5_000);
			const message = Reflect.get(keyring.result as object, "message");
			expect(
				Reflect.get(keyring.result as object, "state"),
				typeof message === "string" ? message : "Native keyring smoke failed",
			).toMatch(/^(found|missing|unavailable)$/);
		},
		60_000,
	);

	smoke(
		"setup, doctor, remember, recall, and transcript recovery work from a clean workspace",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			smokeHome = mkdtempSync(join(tmpdir(), "signet-native-first-use-"));
			const workspace = join(smokeHome, ".agents");
			const sourceCheckout = join(workspace, "signetai");
			const gitLog = join(smokeHome, "git-trace.log");
			const port = await reservePort();
			const origin = `http://127.0.0.1:${port}`;
			const env = {
				...smokeEnv(smokeHome, workspace),
				GIT_TRACE: gitLog,
				GIT_ALLOW_PROTOCOL: "",
				SIGNET_PORT: String(port),
				SIGNET_HOST: "127.0.0.1",
				SIGNET_BIND: "127.0.0.1",
			};

			run(
				binary,
				[
					"setup",
					"--local",
					"--non-interactive",
					"--path",
					workspace,
					"--name",
					"Native First-Use Smoke",
					"--identity-mode",
					"managed",
					"--identity-preset",
					"minimal",
					"--network-mode",
					"localhost",
					"--remote-url",
					origin,
					"--embedding-provider",
					"none",
					"--extraction-provider",
					"none",
					"--skip-git",
					"--disable-signet-secrets",
					"--disable-graphiq",
				],
				env,
				120_000,
			);

			expect(existsSync(sourceCheckout)).toBe(false);
			expect(existsSync(gitLog) ? readFileSync(gitLog, "utf8") : "").not.toMatch(/\bgit (clone|fetch|pull)\b/);
			const agentYaml = readFileSync(join(workspace, "agent.yaml"), "utf8");
			expect(agentYaml).toContain("embedding:\n  provider: none");
			const transcriptPath = join(smokeHome, ".claude", "projects", "-repo", "native-smoke.jsonl");
			mkdirSync(dirname(transcriptPath), { recursive: true });
			writeFileSync(
				transcriptPath,
				JSON.stringify({ sessionId: "native-smoke", cwd: "/repo", message: { role: "user", content: "recover me" } }),
			);
			const settled = new Date(Date.now() - 120_000);
			utimesSync(transcriptPath, settled, settled);
			let daemonOutput = "";
			daemonChild = spawn(binary, [], {
				detached: process.platform !== "win32",
				env: {
					...env,
					SIGNET_DAEMON_ENTRYPOINT: "1",
					SIGNET_PORT: String(port),
					SIGNET_BIND: "127.0.0.1",
					SIGNET_SKIP_AGENT_REGISTER: "1",
					USERPROFILE: smokeHome,
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			daemonChild.stdout?.setEncoding("utf8");
			daemonChild.stderr?.setEncoding("utf8");
			daemonChild.stdout?.on("data", (chunk: string) => {
				daemonOutput += chunk;
			});
			daemonChild.stderr?.on("data", (chunk: string) => {
				daemonOutput += chunk;
			});
			await waitForHealth(origin, daemonChild, () => daemonOutput, workspace);
			const cliEnv = { ...env, SIGNET_DAEMON_URL: origin };

			run(binary, ["sync", "--local"], cliEnv, 30000);
			expect(existsSync(sourceCheckout)).toBe(false);
			expect(existsSync(gitLog) ? readFileSync(gitLog, "utf8") : "").not.toMatch(/\bgit (clone|fetch|pull)\b/);
			const doctor = run(binary, ["doctor", "--local"], cliEnv, 30_000);
			expect(doctor).not.toContain("Missing required identity files");
			const status = parseJsonOutput(run(binary, ["status", "--local", "--json"], cliEnv, 30_000));
			expect(status.validIdentity).toBe(true);
			const inspection = await fetch(`${origin}/api/maintenance/core`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					op: "offline.inspect",
					payload: { scope: { kind: "workspaceBackup" }, includeMemoryCount: true },
				}),
			});
			expect(inspection.status).toBe(200);
			expect(await inspection.json()).toMatchObject({ current: true });

			const sentence = "The native first-use release phrase is cobalt kestrel.";
			const remembered = run(binary, ["remember", "--local", sentence], cliEnv, 30_000);
			expect(remembered).toContain("Saved memory");
			expect(remembered).toContain("no embedding");

			const startedAt = Date.now();
			const recall = parseJsonOutput(
				run(binary, ["recall", "--local", "What is the native first-use release phrase?", "--json"], cliEnv, 30_000),
			);
			expect(Date.now() - startedAt).toBeLessThan(10_000);
			const results = Array.isArray(recall.results) ? recall.results : [];
			expect(
				results.some((row) => typeof row === "object" && row !== null && Reflect.get(row, "content") === sentence),
			).toBe(true);

			const deadline = Date.now() + 90_000;
			while (!daemonOutput.includes("Transcript recovery scan") && Date.now() < deadline) await Bun.sleep(250);
			expect(daemonOutput).toContain("Transcript recovery scan complete");
			expect(daemonOutput).not.toContain("Transcript recovery scan failed");
		},
		4 * 60_000,
	);

	smoke(
		"moves a populated old workspace at start and keeps an older daemon out",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const home = mkdtempSync(join(tmpdir(), "signet-native-old-layout-"));
			smokeHome = home;
			const workspace = join(home, ".agents");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			mkdirSync(join(workspace, ".daemon", "logs"), { recursive: true });
			writeFileSync(join(workspace, "memory", "memories.db"), "");
			writeFileSync(join(workspace, ".daemon", "logs", "old.log"), "kept");
			writeFileSync(join(workspace, "agent.yaml"), "configVersion: 9\nembedding:\n  provider: none\n");
			const cliEnv = (port: number): NodeJS.ProcessEnv => {
				const env: NodeJS.ProcessEnv = {
					...smokeEnv(home, workspace),
					SIGNET_PORT: String(port),
					SIGNET_HOST: "127.0.0.1",
					SIGNET_BIND: "127.0.0.1",
					USERPROFILE: home,
					LOCALAPPDATA: join(home, "AppData", "Local"),
				};
				for (const key of ["SIGNET_DAEMON_URL", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) delete env[key];
				return env;
			};
			const start = (port: number): { readonly child: ChildProcess; readonly output: () => string } => {
				const child = spawn(binary, [], {
					detached: process.platform !== "win32",
					env: { ...cliEnv(port), SIGNET_DAEMON_ENTRYPOINT: "1" },
					stdio: ["ignore", "pipe", "pipe"],
				});
				let output = "";
				for (const stream of [child.stdout, child.stderr])
					stream?.setEncoding("utf8").on("data", (chunk: string) => {
						output += chunk;
					});
				return { child, output: () => output };
			};
			const port = await reservePort();
			const origin = `http://127.0.0.1:${port}`;
			if (process.platform === "darwin") {
				const daemon = start(port);
				daemonChild = daemon.child;
				await waitForHealth(origin, daemon.child, daemon.output, workspace);
			} else {
				const cliLog = join(home, "daemon-start.log");
				const log = openSync(cliLog, "w");
				const started = spawnSync(binary, ["daemon", "start", "--local"], {
					env: cliEnv(port),
					stdio: ["ignore", log, log],
					timeout: 120_000,
				});
				closeSync(log);
				stopStarted = () => run(binary, ["daemon", "stop", "--local"], cliEnv(port), 60_000);
				expect(started.status, readFileSync(cliLog, "utf8")).toBe(0);
				const health: unknown = await (await fetch(`${origin}/health`)).json();
				expect(health).toMatchObject({ agentsDir: workspace });
			}
			const layoutRecord = join(workspace, ".workspace-layout-upgrade.json");
			expect(existsSync(layoutRecord) ? readFileSync(layoutRecord, "utf8") : "").toBe("");
			expect(existsSync(join(workspace, ".daemon"))).toBe(false);
			expect(readFileSync(join(workspace, "runtime", "logs", "old.log"), "utf8")).toBe("kept");
			expect(existsSync(join(workspace, "data", "signet.db"))).toBe(true);
			expect(acquireSingleInstanceLock(join(workspace, "runtime", "daemon.lock"))).toBeNull();
			const second = start(await reservePort());
			const exitCode = await new Promise((resolveExit) => second.child.once("close", resolveExit));
			expect(exitCode, second.output()).toBe(1);
			expect(second.output()).toContain("Another Signet process is already using this workspace");
		},
		3 * 60_000,
	);
});
