import { createMigrationDb } from "../../../core/binding/test/migrations/fixture.ts";

import { afterEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHermeticEnvironment } from "../../../../scripts/run-hermetic-tests";
import { runMigrations } from "../../../core/binding/test/migrations/fixture.ts";
import { resolveWorkspaceLayout } from "../../../core/src/workspace-layout";
import { createDbOwnerClient } from "../db/owner/client";
import { runIncrementalDatabaseIntegrityCheck } from "../db/integrity/incremental";
import { repairVectorAdmissionThroughOwner } from "../embeddings/vectors/projection";
import { REPLACED_DAEMON_PID_ENV, isPidAlive } from "../runtime/shutdown/lifecycle";
import { checkDaemonStart } from "../runtime/shutdown/start-check";
import { upgradeWorkspaceLayout } from "./layout-upgrade";
import { acquireSingleInstanceLock, releaseSingleInstanceLock } from "../../../../tests/support/legacy-startup-lock";
import { reservePort } from "../../../../tests/support/reserve-port";

const daemonScript = join(import.meta.dir, "../daemon.ts");
const tempDirs: string[] = [];

function runtimeEnv(root: string, workspace: string, port: number): NodeJS.ProcessEnv {
	return {
		...buildHermeticEnvironment({ PATH: process.env.PATH, LANG: "C.UTF-8" }, root),
		SIGNET_PATH: workspace,
		SIGNET_WORKSPACE: "",
		SIGNET_PORT: String(port),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		SIGNET_DAEMON_ENTRYPOINT: "1",
		SIGNET_EMBEDDING_WARM_NATIVE: "false",
		SIGNET_TELEMETRY_OPTOUT: "1",
		SIGNET_ANALYTICS_DISABLED: "1",
	};
}

async function until(check: () => boolean | Promise<boolean>, limitMs = 10_000): Promise<void> {
	const deadline = Date.now() + limitMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await Bun.sleep(50);
	}
	throw new Error("daemon observation timed out");
}

function openDatabaseDescriptors(dbPath: string): string[] {
	if (process.platform !== "linux") return [];
	const descriptors: string[] = [];
	for (const pid of readdirSync("/proc")) {
		if (!/^[0-9]+$/.test(pid)) continue;
		try {
			for (const fd of readdirSync(join("/proc", pid, "fd"))) {
				try {
					const target = readlinkSync(join("/proc", pid, "fd", fd));
					if (target.startsWith(dbPath)) descriptors.push(`${pid}:${fd}:${target}`);
				} catch {}
			}
		} catch {}
	}
	return descriptors;
}

function startDaemon(env: NodeJS.ProcessEnv) {
	const child = Bun.spawn([process.execPath, daemonScript], {
		cwd: join(import.meta.dir, "../../../.."),
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	let output = "";
	async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
		for await (const chunk of stream) output += new TextDecoder().decode(chunk);
	}
	const drained = Promise.all([drain(child.stdout), drain(child.stderr)]);
	return {
		child,
		output: () => output,
		async stop() {
			if (child.exitCode === null) child.kill("SIGTERM");
			const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
			try {
				await child.exited;
				await drained;
			} finally {
				clearTimeout(timer);
			}
			if (process.platform === "win32" && env.SIGNET_PATH) {
				rmSync(join(env.SIGNET_PATH, ".daemon", "pid"), { force: true });
			}
		},
	};
}

async function runDaemon(env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
	const daemon = startDaemon(env);
	try {
		await until(() => daemon.child.exitCode !== null);
	} finally {
		await daemon.stop();
	}
	return { code: daemon.child.exitCode, output: daemon.output() };
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("daemon workspace startup preflight", () => {
	it("rejects malformed selected config before creating runtime state", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-invalid-config-startup-"));
		tempDirs.push(root);
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "memory"), { recursive: true });
		const config = "auth:\n  mode: team\n  hunter2: 1\n  hunter2: 2\n";
		const configPath = join(workspace, "agent.yaml");
		writeFileSync(configPath, config);
		writeFileSync(join(workspace, "memory", "memories.db"), "");

		const result = await runDaemon(runtimeEnv(root, workspace, await reservePort()));

		expect(result.code).toBe(1);
		expect(result.output).toContain(`${configPath}: invalid YAML syntax: duplicate key at line 4, column 3`);
		expect(result.output).not.toContain("hunter2");
		expect(readFileSync(configPath, "utf8")).toBe(config);
		expect(Bun.file(join(workspace, "memory", "memories.db")).size).toBe(0);
		expect(Bun.file(join(workspace, ".daemon", "pid")).exists()).resolves.toBe(false);
		expect(Bun.file(join(root, "home", ".agents")).exists()).resolves.toBe(false);
	}, 30_000);

	it("applies team auth before the first listener response and retains it on rejected reload", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-team-auth-startup-"));
		tempDirs.push(root);
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "memory"), { recursive: true });
		writeFileSync(join(workspace, "memory", "memories.db"), "");
		const config = [
			"version: 1",
			"configVersion: 9",
			"embedding:",
			"  provider: none",
			"auth:",
			"  mode: team",
			"capabilities:",
			"  identity:",
			"    mode: off",
			"memory:",
			"  pipelineV2:",
			"    enabled: false",
			"",
		].join("\n");
		const configPath = join(workspace, "agent.yaml");
		writeFileSync(configPath, config);
		const rejected = config.replace("  mode: team", "  mode: config-redaction-sentinel");
		const port = await reservePort();
		const daemon = startDaemon(runtimeEnv(root, workspace, port));
		try {
			await until(async () => {
				try {
					return (await fetch(`http://127.0.0.1:${port}/health/live`, { signal: AbortSignal.timeout(250) })).ok;
				} catch {
					return false;
				}
			});
			const firstResponse = await fetch(`http://127.0.0.1:${port}/api/memory/recall`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ query: "first response auth", agentId: "config-review" }),
				signal: AbortSignal.timeout(5_000),
			});
			expect(firstResponse.status).toBe(401);
			await until(() => daemon.output().includes("Daemon ready"));

			writeFileSync(configPath, rejected);
			await until(() => daemon.output().includes("Rejected runtime config change"));
			const output = daemon.output();
			expect(output).toContain("Rejected runtime config change");
			const afterReload = await fetch(`http://127.0.0.1:${port}/api/memory/recall`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ query: "after rejected reload", agentId: "config-review" }),
				signal: AbortSignal.timeout(5_000),
			});
			expect(afterReload.status).toBe(401);
			expect(readFileSync(configPath, "utf8")).toBe(rejected);
			expect(output).not.toContain("config-redaction-sentinel");
		} finally {
			await daemon.stop();
		}
		expect([0, 143]).toContain(await daemon.child.exited);
		expect(Bun.file(join(workspace, ".daemon", "pid")).exists()).resolves.toBe(false);
	}, 60_000);

	it("stops post-ready conversion before closing the database owner on shutdown", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-conversion-shutdown-"));
		tempDirs.push(root);
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "memory"), { recursive: true });
		const dbPath = join(workspace, "memory", "memories.db");
		const seededDb = createMigrationDb(dbPath);
		runMigrations(seededDb as never);
		seededDb.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
		seededDb.close();
		const config = [
			"version: 1",
			"configVersion: 9",
			"embedding:",
			"  provider: none",
			"auth:",
			"  mode: team",
			"capabilities:",
			"  identity:",
			"    mode: off",
			"memory:",
			"  pipelineV2:",
			"    enabled: false",
			"",
		].join("\n");
		writeFileSync(join(workspace, "agent.yaml"), config);
		upgradeWorkspaceLayout(workspace);
		const owner = createDbOwnerClient({ dbPath: resolveWorkspaceLayout(workspace).database });
		try {
			await owner.initialize(workspace);
			await repairVectorAdmissionThroughOwner(owner);
			let integrity = await runIncrementalDatabaseIntegrityCheck({ owner, tablesPerRun: 64, maxWorkUnits: 64 });
			for (
				let batch = 1;
				batch < 16 &&
				(integrity.phase === "running" || integrity.phase === "timed_out") &&
				integrity.remainingObjects > 64;
				batch += 1
			) {
				integrity = await runIncrementalDatabaseIntegrityCheck({ owner, tablesPerRun: 64, maxWorkUnits: 64 });
			}
			expect(integrity.phase).toBe("running");
			expect(integrity.remainingObjects).toBeGreaterThan(0);
			expect(integrity.remainingObjects).toBeLessThanOrEqual(64);
		} finally {
			await owner.close();
		}
		const activeFile = join(root, "vacuum-active");
		const port = await reservePort();
		const daemon = startDaemon({
			...runtimeEnv(root, workspace, port),
			SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS: "5000",
			SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE: activeFile,
		});
		try {
			await until(async () => {
				try {
					return (await fetch(`http://127.0.0.1:${port}/health/live`, { signal: AbortSignal.timeout(500) })).ok;
				} catch {
					return false;
				}
			});
			const conversionDeadline = Date.now() + 150_000;
			while (
				!(await Bun.file(activeFile).exists()) &&
				daemon.child.exitCode === null &&
				Date.now() < conversionDeadline
			) {
				await Bun.sleep(50);
			}
			expect(await Bun.file(activeFile).exists(), daemon.output().slice(-12_000)).toBe(true);
			const live = await fetch(`http://127.0.0.1:${port}/health/live`, { signal: AbortSignal.timeout(1_000) });
			expect(live.status).toBe(200);
			const beforeShutdown = daemon.output();
			expect(beforeShutdown).toContain("Incremental database integrity slice complete");
			expect(beforeShutdown).toContain("FTS startup maintenance finished");
			await daemon.stop();
		} finally {
			await daemon.stop();
		}
		const output = daemon.output();
		expect(daemon.child.exitCode).toBe(0);
		expect(output).not.toContain("Post-ready conversion worker failed");
		expect(output).not.toContain("Post-ready conversion worker crashed");
		expect(output.toLowerCase()).not.toContain("database is locked");
		const upgradedDbPath = resolveWorkspaceLayout(workspace).database;
		expect(upgradedDbPath).toBe(join(workspace, "data", "signet.db"));
		await until(() => openDatabaseDescriptors(upgradedDbPath).length === 0);
		const db = createMigrationDb(upgradedDbPath, { readonly: true });
		try {
			expect(db.query("SELECT state, attempts FROM _signet_vacuum_conversion WHERE id = 1").get()).toEqual({
				state: "running",
				attempts: 1,
			});
			expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
		} finally {
			db.close();
		}
	}, 180_000);

	it.skipIf(process.platform === "win32")(
		"repairs a doubled configVersion at start and restarts only into a file that starts (#2639)",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "signet-restart-admission-"));
			tempDirs.push(root);
			const workspace = join(root, "workspace");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			writeFileSync(join(workspace, "memory", "memories.db"), "");
			const config = "embedding:\n  provider: none\nmemory:\n  pipelineV2:\n    enabled: false\n";
			const configPath = join(workspace, "agent.yaml");
			writeFileSync(configPath, `configVersion: 9\n${config}configVersion: 8\n`);
			const port = await reservePort();
			const origin = `http://127.0.0.1:${port}`;
			const readyPid = async (): Promise<number | null> => {
				try {
					const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(2_000) });
					const health: unknown = await response.json();
					const ready = typeof health === "object" && health !== null && "db" in health && health.db === true;
					return ready && "pid" in health && typeof health.pid === "number" ? health.pid : null;
				} catch {
					return null;
				}
			};
			const restart = async (): Promise<string> =>
				await (
					await fetch(`${origin}/api/troubleshoot/exec`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ key: "daemon-restart" }),
					})
				).text();
			const daemon = startDaemon(runtimeEnv(root, workspace, port));
			let replacement: number | null = null;
			try {
				await until(async () => daemon.child.exitCode !== null || (await readyPid()) === daemon.child.pid, 60_000);
				expect(daemon.output()).not.toContain("cannot start");
				expect(readFileSync(configPath, "utf8").match(/^configVersion:/gm)).toHaveLength(1);
				const repaired = readFileSync(configPath, "utf8");

				writeFileSync(configPath, "memory: [\n");
				expect(await restart()).toContain("invalid YAML syntax");
				expect(await readyPid()).toBe(daemon.child.pid);

				writeFileSync(configPath, repaired);
				expect(await restart()).toContain('"type":"accepted"');
				await until(async () => {
					const pid = await readyPid();
					replacement = pid === daemon.child.pid ? null : pid;
					return replacement !== null;
				}, 60_000);
				expect(await daemon.child.exited).toBe(0);
			} finally {
				if (replacement !== null) {
					const pid = replacement;
					process.kill(pid, "SIGTERM");
					await until(() => !isPidAlive(pid), 30_000);
				}
				await daemon.stop();
			}
		},
		180_000,
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"refuses a repair that cannot be saved, in the start check as in the start (#2639)",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "signet-readonly-config-"));
			tempDirs.push(root);
			const workspace = join(root, "workspace");
			const target = join(root, "readonly");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			mkdirSync(target);
			writeFileSync(join(workspace, "memory", "memories.db"), "");
			writeFileSync(join(target, "agent.yaml"), "configVersion: 9\nconfigVersion: 8\n");
			symlinkSync(join(target, "agent.yaml"), join(workspace, "agent.yaml"));
			chmodSync(target, 0o555);
			const env = runtimeEnv(root, workspace, await reservePort());
			const daemon = startDaemon(env);
			try {
				expect(await daemon.child.exited).toBe(1);
				await daemon.stop();
				const refusal = await checkDaemonStart([process.execPath, daemonScript], env);
				expect(refusal).toContain("duplicate key");
				expect(daemon.output()).toContain(`Signet cannot start: ${refusal?.split("could not start: ")[1]}`);
			} finally {
				chmodSync(target, 0o755);
				await daemon.stop();
			}
		},
		60_000,
	);

	it("refuses an executable that hangs in the start check, and not one that only exits", async () => {
		const run = (script: string) => checkDaemonStart([process.execPath, "-e", script], process.env, 3_000);
		expect(await run("setInterval(() => {}, 1000)")).toContain("did not answer within 3 seconds");
		expect(await run("process.exit(1)")).toBeUndefined();
	}, 30_000);

	it("keeps the startup lock from the layout move into its run (#2173)", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-startup-handover-"));
		tempDirs.push(root);
		const workspace = join(root, "workspace");
		mkdirSync(join(workspace, "memory"), { recursive: true });
		mkdirSync(join(workspace, ".daemon", "logs"), { recursive: true });
		writeFileSync(join(workspace, ".daemon", "logs", "signet.log"), "kept");
		writeFileSync(join(workspace, "memory", "memories.db"), "");
		writeFileSync(
			join(workspace, "agent.yaml"),
			"configVersion: 9\nembedding:\n  provider: none\nmemory:\n  pipelineV2:\n    enabled: false\n",
		);
		const olderDaemonTakes = (): boolean => {
			const lock = acquireSingleInstanceLock(join(workspace, "runtime", "daemon.lock"));
			if (lock !== null) releaseSingleInstanceLock(lock);
			return lock !== null;
		};
		const replaced = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
		const daemon = startDaemon({
			...runtimeEnv(root, workspace, await reservePort()),
			[REPLACED_DAEMON_PID_ENV]: String(replaced.pid),
		});
		try {
			await until(() => daemon.output().includes("Workspace upgraded in place to layout v2"), 60_000);
			expect(olderDaemonTakes()).toBe(false);
			replaced.kill();
			await until(() => daemon.output().includes("Daemon ready"), 60_000);
			expect(olderDaemonTakes()).toBe(false);
		} finally {
			replaced.kill();
			await daemon.stop();
		}
		expect(olderDaemonTakes()).toBe(true);
	}, 180_000);

	it("fails closed when the configured workspace is moved aside", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-workspace-startup-"));
		tempDirs.push(root);
		const workspace = join(root, "workspace");
		const movedWorkspace = join(root, "moved-workspace");
		const configHome = join(root, "config");
		mkdirSync(join(workspace, "memory"), { recursive: true });
		mkdirSync(join(configHome, "signet"), { recursive: true });
		writeFileSync(join(workspace, "agent.yaml"), "name: Regression\n");
		writeFileSync(join(workspace, "memory", "memories.db"), "existing database\n");
		writeFileSync(
			join(configHome, "signet", "workspace.json"),
			JSON.stringify({ version: 1, workspace, updatedAt: new Date().toISOString() }),
		);
		renameSync(workspace, movedWorkspace);

		const result = await runDaemon({
			...process.env,
			HOME: join(root, "home"),
			XDG_CONFIG_HOME: configHome,
			SIGNET_PATH: "",
			SIGNET_WORKSPACE: "",
			SIGNET_PORT: "39817",
			SIGNET_DISABLE_TELEMETRY: "1",
			SIGNET_ANALYTICS_DISABLED: "1",
		});

		expect(result.code).toBe(1);
		expect(result.output).toContain("Signet cannot start: missing workspace");
		expect(result.output).toContain("will not recreate it");
		expect(readFileSync(join(movedWorkspace, "agent.yaml"), "utf8")).toContain("Regression");
		expect(Bun.file(workspace).exists()).resolves.toBe(false);
	});
});
