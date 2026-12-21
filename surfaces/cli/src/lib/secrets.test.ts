import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	__setSecretStoreLockHookForTests,
	getLocalSecretValue,
	resolveWorkspaceLayout,
	setMachineIdResolverForTests,
	setSecretKeyringAdapterForTests,
} from "@signet/core";
import {
	acquireSingleInstanceLock,
	releaseSingleInstanceLock,
} from "../../../../platform/daemon/src/runtime/service/single-instance-lock";
import { createOfflineSecretApiCall, createSecretCommandApiCall } from "./secrets.js";

const originalSignetPath = process.env.SIGNET_PATH;
const originalDbusSessionBusAddress = process.env.DBUS_SESSION_BUS_ADDRESS;
let workspace = "";
let writerScript = "";

function runWriter(
	script: string,
	name: string,
	value: string,
	extraEnv: Record<string, string> = {},
): Promise<number> {
	return runSecretProcess(script, [name, value], extraEnv);
}

function runSecretProcess(script: string, args: string[], extraEnv: Record<string, string> = {}): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [script, ...args], {
			env: { ...process.env, SIGNET_PATH: workspace, ...extraEnv },
			stdio: "ignore",
		});
		child.once("error", reject);
		child.once("exit", (code) => resolve(code ?? 1));
	});
}

async function waitForFile(path: string): Promise<void> {
	for (let attempt = 0; attempt < 500; attempt += 1) {
		if (existsSync(path)) return;
		await new Promise<void>((resolve) => setTimeout(resolve, 2));
	}
	throw new Error(`Timed out waiting for ${path}`);
}

async function waitForFileWithin(path: string, attempts: number): Promise<boolean> {
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		if (existsSync(path)) return true;
		await new Promise<void>((resolve) => setTimeout(resolve, 2));
	}
	return existsSync(path);
}

function headlessKeyring() {
	return {
		platform: "test",
		service: "test",
		account: "test",
		async get() {
			return { state: "unavailable" as const, message: "no Secret Service on this host", backend: "absent" as const };
		},
		async set() {
			return { state: "unavailable" as const, message: "no Secret Service on this host", backend: "absent" as const };
		},
	};
}

function nativeKeyring(value: string) {
	return {
		platform: "test",
		service: "test",
		account: "test",
		async get() {
			return { state: "found" as const, value };
		},
		async set(nextValue: string) {
			return { state: "found" as const, value: nextValue };
		},
	};
}

function writeMigrationRaceScript(path: string): void {
	writeFileSync(
		path,
		[
			'import { existsSync, writeFileSync } from "node:fs";',
			'import { __setSecretStoreLockHookForTests, __setSecretStoreWriteHookForTests, getLocalSecretValue, putLocalSecret, setMachineIdResolverForTests, setSecretKeyringAdapterForTests } from "@signet/core";',
			'const nativeKey = process.env.SIGNET_NATIVE_KEY ?? "";',
			"if (process.env.SIGNET_MACHINE_ID) setMachineIdResolverForTests(() => process.env.SIGNET_MACHINE_ID);",
			'const foundKeyring = { platform: "test", service: "test", account: "test", async get() { return { state: "found", value: nativeKey }; }, async set(value) { return { state: "found", value }; } };',
			'const dynamicReadKeyring = { platform: "test", service: "test", account: "test", async get() { return existsSync(process.env.SIGNET_READ_LOCK_READY ?? "") ? { state: "found", value: nativeKey } : { state: "unavailable" }; }, async set() { return { state: "unavailable" }; } };',
			'const headlessKeyring = { platform: "test", service: "test", account: "test", async get() { return { state: "unavailable", backend: "absent" }; }, async set() { return { state: "unavailable", backend: "absent" }; } };',
			'const keyring = process.env.SIGNET_KEYRING === "found" ? foundKeyring : process.env.SIGNET_READ_DYNAMIC ? dynamicReadKeyring : headlessKeyring;',
			"setSecretKeyringAdapterForTests(keyring);",
			'if (process.env.SIGNET_MIGRATION_READY && process.env.SIGNET_MIGRATION_GO) __setSecretStoreWriteHookForTests((stage) => { if (stage !== "after-write") return; writeFileSync(process.env.SIGNET_MIGRATION_READY, "ready"); while (!existsSync(process.env.SIGNET_MIGRATION_GO)) {} });',
			'if (process.env.SIGNET_WRITER_LOCK_READY && process.env.SIGNET_WRITER_LOCK_GO) __setSecretStoreLockHookForTests((stage) => { if (stage !== "after-acquire") return; writeFileSync(process.env.SIGNET_WRITER_LOCK_READY, "ready"); while (!existsSync(process.env.SIGNET_WRITER_LOCK_GO)) {} });',
			'if (process.env.SIGNET_READ_LOCK_READY && process.env.SIGNET_READ_LOCK_GO) __setSecretStoreLockHookForTests((stage) => { if (stage !== "after-acquire") return; writeFileSync(process.env.SIGNET_READ_LOCK_READY, "ready"); while (!existsSync(process.env.SIGNET_READ_LOCK_GO)) {} });',
			'if (process.env.SIGNET_WRITER_STARTED) writeFileSync(process.env.SIGNET_WRITER_STARTED, "started");',
			'if (process.argv[2] === "read") await getLocalSecretValue("BASE"); else await putLocalSecret("WRITER", "writer-value");',
			'if (process.env.SIGNET_WRITER_DONE) writeFileSync(process.env.SIGNET_WRITER_DONE, "done");',
		].join("\n"),
		"utf-8",
	);
}

afterEach(() => {
	__setSecretStoreLockHookForTests(null);
	setSecretKeyringAdapterForTests(null);
	if (originalSignetPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = originalSignetPath;
	if (originalDbusSessionBusAddress === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
	else process.env.DBUS_SESSION_BUS_ADDRESS = originalDbusSessionBusAddress;
	if (workspace) rmSync(workspace, { recursive: true, force: true });
	workspace = "";
	if (writerScript) rmSync(writerScript, { force: true });
	writerScript = "";
});

describe("daemonless secret API", () => {
	test("round-trips local secrets without a daemon", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-offline-secrets-"));
		process.env.SIGNET_PATH = workspace;
		setSecretKeyringAdapterForTests(headlessKeyring());
		const api = createOfflineSecretApiCall();

		expect(await api("GET", "/api/secrets")).toEqual({ ok: true, data: { secrets: [], provider: "local" } });
		expect(await api("POST", "/api/secrets/OFFLINE_KEY", { value: "offline-value" })).toEqual({
			ok: true,
			data: { success: true, name: "OFFLINE_KEY" },
		});
		expect(await api("GET", "/api/secrets")).toEqual({
			ok: true,
			data: { secrets: ["OFFLINE_KEY"], provider: "local" },
		});
		expect(await api("DELETE", "/api/secrets/OFFLINE_KEY")).toEqual({
			ok: true,
			data: { success: true, name: "OFFLINE_KEY" },
		});
		expect(await api("GET", "/api/secrets")).toEqual({ ok: true, data: { secrets: [], provider: "local" } });
	});

	test("executes a local secret synchronously without a daemon", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-offline-secret-exec-"));
		process.env.SIGNET_PATH = workspace;
		setSecretKeyringAdapterForTests(headlessKeyring());
		const api = createOfflineSecretApiCall();
		await api("POST", "/api/secrets/OFFLINE_KEY", { value: "offline-value" });
		const script = join(workspace, "print-secret.mjs");
		writeFileSync(script, "process.stdout.write(process.env.OFFLINE_KEY ?? '');\n");

		const response = await api("POST", "/api/secrets/exec", {
			command: `bun ${script}`,
			secrets: { OFFLINE_KEY: "OFFLINE_KEY" },
		});
		expect(response.ok).toBe(true);
		if (!response.ok) return;
		expect(response.data.status).toBe("completed");
		expect(response.data.id).toBeNull();
		expect(response.data.result.stdout).toBe("[REDACTED]");
	});

	test("does not leak short secrets from offline exec output", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-offline-short-secret-exec-"));
		process.env.SIGNET_PATH = workspace;
		setSecretKeyringAdapterForTests(headlessKeyring());
		const api = createOfflineSecretApiCall();
		await api("POST", "/api/secrets/SHORT_KEY", { value: "x" });
		const script = join(workspace, "print-short-secret.mjs");
		writeFileSync(script, "process.stdout.write(process.env.SHORT_KEY ?? '');\n");

		const response = await api("POST", "/api/secrets/exec", {
			command: `bun ${script}`,
			secrets: { SHORT_KEY: "SHORT_KEY" },
		});
		expect(response.ok).toBe(true);
		if (!response.ok) return;
		expect(response.data.result.stdout).not.toContain("x");
		expect(response.data.result.stdout).toBe("[REDACTED]");
	});

	test("falls back to synchronous encrypted-store exec when D-Bus is absent", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-headless-secret-exec-"));
		process.env.SIGNET_PATH = workspace;
		delete process.env.DBUS_SESSION_BUS_ADDRESS;
		setSecretKeyringAdapterForTests(headlessKeyring());
		const offline = createOfflineSecretApiCall();
		await offline("POST", "/api/secrets/HEADLESS_KEY", { value: "headless-value" });
		const script = join(workspace, "print-headless-secret.mjs");
		writeFileSync(script, "process.stdout.write(process.env.HEADLESS_KEY ?? '');\n");
		let daemonCalls = 0;
		const api = createSecretCommandApiCall({
			daemonApiCall: async () => {
				daemonCalls += 1;
				return { ok: true, data: { daemon: true } };
			},
			offlineApiCall: offline,
			claimWorkspace: () => ({ owned: true }),
			daemonWorkspace: async () => workspace,
			agentsDir: workspace,
		});

		const response = await api("POST", "/api/secrets/exec", {
			command: `bun ${script}`,
			secrets: { HEADLESS_KEY: "HEADLESS_KEY" },
		});

		expect(daemonCalls).toBe(0);
		expect(response.ok).toBe(true);
		if (!response.ok) return;
		expect(response.data.result.stdout).toBe("[REDACTED]");
		expect(response.data.result.stdout).not.toContain("headless-value");
	});

	test("keeps daemon keyring preference and fail-closed keyring classifications", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-keyring-preference-"));
		const offline = createOfflineSecretApiCall();
		let daemonCalls = 0;
		const daemon = async () => {
			daemonCalls += 1;
			return { ok: true, data: { daemon: true } };
		};

		const foundApi = createSecretCommandApiCall({
			daemonApiCall: daemon,
			offlineApiCall: offline,
			claimWorkspace: () => ({ owned: true }),
			daemonWorkspace: async () => workspace,
			agentsDir: workspace,
			readKeyring: async () => ({ state: "found", value: "not-used-by-test" }),
		});
		expect(await foundApi("GET", "/api/secrets")).toEqual({ ok: true, data: { daemon: true } });
		expect(daemonCalls).toBe(1);

		const lockedApi = createSecretCommandApiCall({
			daemonApiCall: daemon,
			offlineApiCall: offline,
			claimWorkspace: () => ({ owned: true }),
			daemonWorkspace: async () => workspace,
			agentsDir: workspace,
			readKeyring: async () => ({ state: "locked", message: "keyring is locked" }),
		});
		expect(await lockedApi("POST", "/api/secrets/exec", { command: "true", secrets: { X: "X" } })).toEqual({
			ok: true,
			data: { daemon: true },
		});
		expect(daemonCalls).toBe(2);
	});

	test("serializes racing CLI and daemon store writers", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-concurrent-secrets-"));
		const writer = join(import.meta.dir, `.secret-writer-${process.pid}.mjs`);
		writerScript = writer;
		const ownerReady = join(workspace, "owner-ready");
		const ownerGo = join(workspace, "owner-go");
		const loserStarted = join(workspace, "loser-started");
		writeFileSync(
			writer,
			[
				'import { existsSync, writeFileSync } from "node:fs";',
				'import { __setSecretStoreLockHookForTests, putLocalSecret, setSecretKeyringAdapterForTests } from "@signet/core";',
				'setSecretKeyringAdapterForTests({ platform: "test", service: "test", account: "test", async get() { return { state: "unavailable", backend: "absent" }; }, async set() { return { state: "unavailable", backend: "absent" }; } });',
				'const pause = (stage, expected, ready, go) => { if (stage !== expected || !ready || !go) return; writeFileSync(ready, "ready"); while (!existsSync(go)) {} };',
				'if (process.env.SIGNET_LOCK_READY || process.env.SIGNET_STALE_READY) __setSecretStoreLockHookForTests((stage) => { pause(stage, "after-acquire", process.env.SIGNET_LOCK_READY, process.env.SIGNET_LOCK_GO); pause(stage, "after-stale-check", process.env.SIGNET_STALE_READY, process.env.SIGNET_STALE_GO); });',
				'if (process.env.SIGNET_WRITER_STARTED) writeFileSync(process.env.SIGNET_WRITER_STARTED, "started");',
				"await putLocalSecret(process.argv[2], process.argv[3]);",
			].join("\n"),
		);

		const owner = runWriter(writer, "FIRST_KEY", "first", {
			SIGNET_LOCK_READY: ownerReady,
			SIGNET_LOCK_GO: ownerGo,
		});
		await waitForFile(ownerReady);
		const loser = runWriter(writer, "SECOND_KEY", "second", { SIGNET_WRITER_STARTED: loserStarted });
		await waitForFile(loserStarted);
		writeFileSync(ownerGo, "go");
		expect(await Promise.all([owner, loser])).toEqual([0, 0]);
		process.env.SIGNET_PATH = workspace;
		setSecretKeyringAdapterForTests(headlessKeyring());
		expect(await createOfflineSecretApiCall()("GET", "/api/secrets")).toEqual({
			ok: true,
			data: { secrets: ["FIRST_KEY", "SECOND_KEY"], provider: "local" },
		});
	});

	test("does not lose a writer during legacy-to-native migration", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-migration-write-race-"));
		process.env.SIGNET_PATH = workspace;
		const script = join(import.meta.dir, `.secret-migration-race-${process.pid}.mjs`);
		writerScript = script;
		writeMigrationRaceScript(script);
		setSecretKeyringAdapterForTests(headlessKeyring());
		await createOfflineSecretApiCall()("POST", "/api/secrets/BASE", { value: "base-value" });

		const nativeKey = Buffer.alloc(32, 7).toString("base64");
		const migrationReady = join(workspace, "migration-ready");
		const migrationGo = join(workspace, "migration-go");
		const writerStarted = join(workspace, "writer-started");
		const writerLockReady = join(workspace, "writer-lock-ready");
		const writerLockGo = join(workspace, "writer-lock-go");
		const writerDone = join(workspace, "writer-done");
		const migration = runSecretProcess(script, ["read"], {
			SIGNET_KEYRING: "found",
			SIGNET_NATIVE_KEY: nativeKey,
			SIGNET_MIGRATION_READY: migrationReady,
			SIGNET_MIGRATION_GO: migrationGo,
		});
		await waitForFile(migrationReady);

		const writer = runSecretProcess(script, ["write"], {
			SIGNET_KEYRING: "found",
			SIGNET_NATIVE_KEY: nativeKey,
			SIGNET_WRITER_STARTED: writerStarted,
			SIGNET_WRITER_LOCK_READY: writerLockReady,
			SIGNET_WRITER_LOCK_GO: writerLockGo,
			SIGNET_WRITER_DONE: writerDone,
		});
		await waitForFile(writerStarted);
		const writerAcquiredBeforeMigration = await waitForFileWithin(writerLockReady, 200);
		if (writerAcquiredBeforeMigration) {
			writeFileSync(writerLockGo, "go");
			await waitForFile(writerDone);
			writeFileSync(migrationGo, "go");
		} else {
			writeFileSync(migrationGo, "go");
			await waitForFile(writerLockReady);
			writeFileSync(writerLockGo, "go");
		}
		expect(await Promise.all([migration, writer])).toEqual([0, 0]);
		expect(writerAcquiredBeforeMigration).toBe(false);

		setSecretKeyringAdapterForTests(nativeKeyring(nativeKey));
		expect(await getLocalSecretValue("BASE")).toBe("base-value");
		expect(await getLocalSecretValue("WRITER")).toBe("writer-value");
	});

	test("serializes a legacy read behind concurrent keyring migration", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-migration-read-race-"));
		process.env.SIGNET_PATH = workspace;
		const script = join(import.meta.dir, `.secret-migration-read-race-${process.pid}.mjs`);
		writerScript = script;
		writeMigrationRaceScript(script);
		setSecretKeyringAdapterForTests(headlessKeyring());
		setMachineIdResolverForTests(() => "legacy-machine-id");
		await createOfflineSecretApiCall()("POST", "/api/secrets/BASE", { value: "base-value" });
		rmSync(join(workspace, ".secrets", ".machine-id"));
		setMachineIdResolverForTests(null);

		const nativeKey = Buffer.alloc(32, 8).toString("base64");
		const migrationReady = join(workspace, "migration-read-ready");
		const migrationGo = join(workspace, "migration-read-go");
		const readLockReady = join(workspace, "read-lock-ready");
		const readLockGo = join(workspace, "read-lock-go");
		const migration = runSecretProcess(script, ["read"], {
			SIGNET_KEYRING: "found",
			SIGNET_MACHINE_ID: "legacy-machine-id",
			SIGNET_NATIVE_KEY: nativeKey,
			SIGNET_MIGRATION_READY: migrationReady,
			SIGNET_MIGRATION_GO: migrationGo,
		});
		await waitForFile(migrationReady);

		const read = runSecretProcess(script, ["read"], {
			SIGNET_MACHINE_ID: "reader-machine-id",
			SIGNET_NATIVE_KEY: nativeKey,
			SIGNET_READ_DYNAMIC: "1",
			SIGNET_READ_LOCK_READY: readLockReady,
			SIGNET_READ_LOCK_GO: readLockGo,
		});
		expect(await waitForFileWithin(readLockReady, 200)).toBe(false);

		writeFileSync(migrationGo, "go");
		const readAcquiredAfterMigration = await waitForFileWithin(readLockReady, 500);
		if (readAcquiredAfterMigration) writeFileSync(readLockGo, "go");
		expect(await Promise.all([migration, read])).toEqual([0, 0]);
		expect(readAcquiredAfterMigration).toBe(true);
		setSecretKeyringAdapterForTests(nativeKeyring(nativeKey));
		expect(await getLocalSecretValue("BASE")).toBe("base-value");
	});

	test("keeps both secrets when migration completes before a writer starts", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-migration-before-write-"));
		process.env.SIGNET_PATH = workspace;
		const script = join(import.meta.dir, `.secret-migration-order-${process.pid}.mjs`);
		writerScript = script;
		writeMigrationRaceScript(script);
		setSecretKeyringAdapterForTests(headlessKeyring());
		await createOfflineSecretApiCall()("POST", "/api/secrets/BASE", { value: "base-value" });

		const nativeKey = Buffer.alloc(32, 9).toString("base64");
		expect(
			await runSecretProcess(script, ["read"], {
				SIGNET_KEYRING: "found",
				SIGNET_NATIVE_KEY: nativeKey,
			}),
		).toBe(0);
		expect(
			await runSecretProcess(script, ["write"], {
				SIGNET_KEYRING: "found",
				SIGNET_NATIVE_KEY: nativeKey,
			}),
		).toBe(0);

		setSecretKeyringAdapterForTests(nativeKeyring(nativeKey));
		expect(await getLocalSecretValue("BASE")).toBe("base-value");
		expect(await getLocalSecretValue("WRITER")).toBe("writer-value");
	});

	test("a delayed stale reaper cannot remove a newly reacquired lock", async () => {
		workspace = mkdtempSync(join(tmpdir(), "signet-delayed-stale-reaper-"));
		const lockDirectory = join(workspace, ".secrets", "secrets.enc.lock");
		mkdirSync(lockDirectory, { recursive: true });
		writeFileSync(join(lockDirectory, "owner"), "999999999-dead-owner\n");

		const writer = join(import.meta.dir, `.secret-stale-writer-${process.pid}.mjs`);
		writerScript = writer;
		const staleReady = join(workspace, "stale-ready");
		const staleGo = join(workspace, "stale-go");
		const replacementReady = join(workspace, "replacement-ready");
		const replacementGo = join(workspace, "replacement-go");
		writeFileSync(
			writer,
			[
				'import { existsSync, writeFileSync } from "node:fs";',
				'import { __setSecretStoreLockHookForTests, putLocalSecret, setSecretKeyringAdapterForTests } from "@signet/core";',
				'setSecretKeyringAdapterForTests({ platform: "test", service: "test", account: "test", async get() { return { state: "unavailable", backend: "absent" }; }, async set() { return { state: "unavailable", backend: "absent" }; } });',
				'const pause = (stage, expected, ready, go) => { if (stage !== expected || !ready || !go) return; writeFileSync(ready, "ready"); while (!existsSync(go)) {} };',
				'__setSecretStoreLockHookForTests((stage) => { pause(stage, "after-acquire", process.env.SIGNET_LOCK_READY, process.env.SIGNET_LOCK_GO); pause(stage, "after-stale-check", process.env.SIGNET_STALE_READY, process.env.SIGNET_STALE_GO); });',
				"await putLocalSecret(process.argv[2], process.argv[3]);",
			].join("\n"),
		);

		const reaper = runWriter(writer, "FIRST_KEY", "first", {
			SIGNET_STALE_READY: staleReady,
			SIGNET_STALE_GO: staleGo,
		});
		await waitForFile(staleReady);

		const replacement = runWriter(writer, "SECOND_KEY", "second", {
			SIGNET_LOCK_READY: replacementReady,
			SIGNET_LOCK_GO: replacementGo,
		});
		await waitForFile(replacementReady);
		const replacementOwner = readFileSync(join(lockDirectory, "owner"), "utf-8");

		writeFileSync(staleGo, "go");
		await new Promise<void>((resolve) => setTimeout(resolve, 25));
		expect(readFileSync(join(lockDirectory, "owner"), "utf-8")).toBe(replacementOwner);
		writeFileSync(replacementGo, "go");
		expect(await Promise.all([reaper, replacement])).toEqual([0, 0]);

		process.env.SIGNET_PATH = workspace;
		setSecretKeyringAdapterForTests(headlessKeyring());
		expect(await getLocalSecretValue("FIRST_KEY")).toBe("first");
		expect(await getLocalSecretValue("SECOND_KEY")).toBe("second");
	});

	test("keeps external provider operations daemon-only", async () => {
		const api = createOfflineSecretApiCall();
		expect(await api("GET", "/api/secrets/bitwarden/status")).toEqual({
			ok: false,
			data: { error: "This secret operation requires a running Signet daemon" },
		});
	});
});

describe("secret operations and the workspace owner", () => {
	interface CliRun {
		readonly code: number;
		readonly result: { readonly ok: boolean; readonly data: Record<string, unknown> };
		readonly local: readonly string[];
	}

	function writeCliScript(path: string): void {
		writeFileSync(
			path,
			[
				'import { listLocalSecretNames, setSecretKeyringAdapterForTests } from "@signet/core";',
				'import { createDaemonClient } from "./daemon.js";',
				'import { createDaemonWorkspaceProbe, createOfflineSecretApiCall, createSecretCommandApiCall } from "./secrets.js";',
				'const state = process.env.SIGNET_TEST_KEYRING === "found" ? { state: "found", value: "unused" } : { state: "unavailable", backend: "absent" };',
				'setSecretKeyringAdapterForTests({ platform: "test", service: "test", account: "test", async get() { return state; }, async set() { return state; } });',
				"const agentsDir = process.env.SIGNET_PATH ?? '';",
				"const client = createDaemonClient(9, agentsDir);",
				"const api = createSecretCommandApiCall({ daemonApiCall: client.secretApiCall, offlineApiCall: createOfflineSecretApiCall(), daemonWorkspace: createDaemonWorkspaceProbe(client.fetchDaemonResult), agentsDir });",
				"const [method, path, value] = process.argv.slice(2);",
				"const result = await api(method, path, value ? { value } : undefined);",
				"process.stdout.write(JSON.stringify({ result, local: listLocalSecretNames() }));",
				"process.exit(0);",
			].join("\n"),
			"utf-8",
		);
	}

	function runCli(
		script: string,
		daemonUrl: string,
		args: readonly string[],
		extraEnv: Record<string, string> = {},
	): Promise<CliRun> {
		return new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [script, ...args], {
				env: { ...process.env, SIGNET_PATH: workspace, SIGNET_DAEMON_URL: daemonUrl, ...extraEnv },
				stdio: ["ignore", "pipe", "inherit"],
			});
			let stdout = "";
			child.stdout.on("data", (chunk: Buffer) => {
				stdout += chunk.toString("utf8");
			});
			child.once("error", reject);
			child.once("exit", (code) => resolve({ code: code ?? 1, ...JSON.parse(stdout || "{}") }));
		});
	}

	function fakeDaemon(
		servedWorkspace: string,
		accept = true,
	): {
		readonly url: string;
		readonly requests: Array<{ readonly method: string; readonly path: string; readonly body: string }>;
		readonly stop: () => void;
	} {
		const requests: Array<{ readonly method: string; readonly path: string; readonly body: string }> = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/health/live") return Response.json({ status: "ok" });
				if (path === "/health") return Response.json({ status: "healthy", agentsDir: servedWorkspace });
				if (!path.startsWith("/api/")) return new Response(null, { status: 204 });
				requests.push({ method: request.method, path, body: await request.text() });
				return accept
					? Response.json({ success: true, secrets: ["FROM_DAEMON"] })
					: Response.json({ error: "keyring unavailable in the daemon" }, { status: 503 });
			},
		});
		return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
	}

	function holdOwnerLock(root: string): () => void {
		const lock = acquireSingleInstanceLock(join(resolveWorkspaceLayout(root).runtime, "daemon.lock"));
		if (lock === null) throw new Error("test could not take the workspace owner lock");
		return () => releaseSingleInstanceLock(lock);
	}

	function prepare(name: string): { readonly other: string } {
		workspace = mkdtempSync(join(tmpdir(), `signet-cli-${name}-a-`));
		const other = mkdtempSync(join(tmpdir(), `signet-cli-${name}-b-`));
		otherWorkspaces.push(other);
		writerScript = join(import.meta.dir, `.secret-cli-${process.pid}.mjs`);
		writeCliScript(writerScript);
		return { other };
	}

	const otherWorkspaces: string[] = [];
	afterEach(() => {
		for (const path of otherWorkspaces.splice(0)) rmSync(path, { recursive: true, force: true });
	});

	test("writes to the selected workspace when it has no owner, even if another workspace's daemon answers", async () => {
		const { other } = prepare("unowned");
		const daemon = fakeDaemon(other);
		try {
			const put = await runCli(writerScript, daemon.url, ["POST", "/api/secrets/CLI_KEY", "cli-value"]);
			expect(put.result.ok).toBe(true);
			expect(put.local).toEqual(["CLI_KEY"]);
			expect(daemon.requests).toEqual([]);
			expect(existsSync(join(other, ".secrets"))).toBe(false);
		} finally {
			daemon.stop();
		}
	});

	test("fails closed when the selected workspace has an owner but another workspace's daemon answers", async () => {
		const { other } = prepare("foreign");
		const release = holdOwnerLock(workspace);
		const daemon = fakeDaemon(other);
		try {
			const put = await runCli(writerScript, daemon.url, ["POST", "/api/secrets/CLI_KEY", "cli-value"]);
			expect(put.result.ok).toBe(false);
			const error = String(put.result.data.error);
			expect(error).toContain(realpathSync(workspace));
			expect(error).toContain(realpathSync(other));
			expect(error).toContain("SIGNET_DAEMON_URL");
			expect(put.local).toEqual([]);
			expect(daemon.requests).toEqual([]);

			const list = await runCli(writerScript, daemon.url, ["GET", "/api/secrets"], { SIGNET_TEST_KEYRING: "found" });
			expect(list.result.ok).toBe(false);
			expect(daemon.requests).toEqual([]);
		} finally {
			daemon.stop();
			release();
		}
	});

	test("fails closed when the selected workspace's owner is unreachable", async () => {
		prepare("unreachable");
		const release = holdOwnerLock(workspace);
		try {
			const put = await runCli(writerScript, "http://127.0.0.1:9", ["POST", "/api/secrets/CLI_KEY", "cli-value"]);
			expect(put.result.ok).toBe(false);
			expect(String(put.result.data.error)).toContain("did not report a workspace");
			expect(put.local).toEqual([]);
		} finally {
			release();
		}
	});

	test("routes puts and deletes to the selected workspace's own daemon even when the CLI keyring is unavailable", async () => {
		prepare("owned");
		const release = holdOwnerLock(workspace);
		const daemon = fakeDaemon(workspace);
		try {
			const put = await runCli(writerScript, daemon.url, ["POST", "/api/secrets/CLI_KEY", "cli-value"]);
			expect(put.code).toBe(0);
			expect(put.result.ok).toBe(true);
			const removed = await runCli(writerScript, daemon.url, ["DELETE", "/api/secrets/CLI_KEY"]);
			expect(removed.result.ok).toBe(true);
			expect(daemon.requests.map((request) => [request.method, request.path])).toEqual([
				["POST", "/api/secrets/CLI_KEY"],
				["DELETE", "/api/secrets/CLI_KEY"],
			]);
			expect(JSON.parse(daemon.requests[0]?.body ?? "{}")).toEqual({ value: "cli-value" });
			expect(put.local).toEqual([]);
			expect(existsSync(join(workspace, ".secrets", "secrets.enc"))).toBe(false);
		} finally {
			daemon.stop();
			release();
		}
	});

	test("fails closed instead of writing directly when the workspace's own daemon rejects the change", async () => {
		prepare("reject");
		const release = holdOwnerLock(workspace);
		const daemon = fakeDaemon(workspace, false);
		try {
			const put = await runCli(writerScript, daemon.url, ["POST", "/api/secrets/CLI_KEY", "cli-value"]);
			expect(put.result).toEqual({ ok: false, data: { error: "keyring unavailable in the daemon" } });
			expect(put.local).toEqual([]);
			expect(daemon.requests).toHaveLength(1);
		} finally {
			daemon.stop();
			release();
		}
	});

	test("writes the store directly when no daemon is running", async () => {
		prepare("offline");
		const put = await runCli(writerScript, "http://127.0.0.1:9", ["POST", "/api/secrets/CLI_KEY", "cli-value"]);
		expect(put.result.ok).toBe(true);
		expect(put.local).toEqual(["CLI_KEY"]);
	});

	function writeCommandScript(path: string): void {
		writeFileSync(
			path,
			[
				'import { writeFileSync } from "node:fs";',
				'import { Command } from "commander";',
				'import { listLocalSecretNames, setSecretKeyringAdapterForTests } from "@signet/core";',
				'import { registerSecretCommands } from "../commands/secret.js";',
				'import { createDaemonClient } from "./daemon.js";',
				'import { registerOrganizationTarget } from "./organization-target.js";',
				'import { createDaemonWorkspaceProbe, createOfflineSecretApiCall, createSecretCommandApiCall } from "./secrets.js";',
				'const state = { state: "unavailable", backend: "absent" };',
				'setSecretKeyringAdapterForTests({ platform: "test", service: "test", account: "test", async get() { return state; }, async set() { return state; } });',
				"const agentsDir = process.env.SIGNET_PATH ?? '';",
				"process.on('exit', (code) => writeFileSync(process.env.SIGNET_TEST_RESULT ?? '', JSON.stringify({ code, local: listLocalSecretNames() })));",
				"const client = createDaemonClient(9, agentsDir);",
				"const program = new Command();",
				"registerOrganizationTarget(program);",
				"registerSecretCommands(program, { ensureDaemonForSecrets: async () => true, secretApiCall: createSecretCommandApiCall({ daemonApiCall: client.secretApiCall, offlineApiCall: createOfflineSecretApiCall(), daemonWorkspace: createDaemonWorkspaceProbe(client.fetchDaemonResult), agentsDir }) });",
				"await program.parseAsync(process.argv.slice(2), { from: 'user' });",
				"process.exit(0);",
			].join("\n"),
			"utf-8",
		);
	}

	function runCommand(
		script: string,
		env: Record<string, string>,
		args: readonly string[],
	): Promise<{ readonly code: number; readonly local: readonly string[] }> {
		const result = join(workspace, "command-result.json");
		return new Promise((resolve, reject) => {
			const childEnv: Record<string, string | undefined> = {
				...process.env,
				SIGNET_PATH: workspace,
				SIGNET_TEST_RESULT: result,
				...env,
			};
			if (!("SIGNET_API_KEY" in env)) delete childEnv.SIGNET_API_KEY;
			const child = spawn(process.execPath, [script, ...args], { env: childEnv, stdio: ["pipe", "ignore", "ignore"] });
			child.stdin.end("y\n");
			child.once("error", reject);
			child.once("exit", () => resolve(JSON.parse(readFileSync(result, "utf8"))));
		});
	}

	test("sends --org secret commands to the organization even when no local daemon owns the workspace", async () => {
		prepare("org");
		writeCommandScript(writerScript);
		const org = fakeDaemon(workspace);
		try {
			const env = { SIGNET_DAEMON_URL: org.url, SIGNET_API_KEY: "fixture" };
			const put = await runCommand(writerScript, env, ["--org", "secret", "put", "ORG_ONLY_TEST", "fixture"]);
			expect(put).toEqual({ code: 0, local: [] });
			const removed = await runCommand(writerScript, env, ["--org", "secret", "delete", "ORG_ONLY_TEST"]);
			expect(removed).toEqual({ code: 0, local: [] });
			const list = await runCommand(writerScript, env, ["--org", "secret", "list"]);
			expect(list).toEqual({ code: 0, local: [] });
			expect(org.requests.map((request) => [request.method, request.path])).toEqual([
				["POST", "/api/secrets/ORG_ONLY_TEST"],
				["DELETE", "/api/secrets/ORG_ONLY_TEST"],
				["GET", "/api/secrets"],
			]);
			expect(existsSync(join(workspace, ".secrets", "secrets.enc"))).toBe(false);
		} finally {
			org.stop();
		}
	});

	test("checks the workspace of a daemon selected with SIGNET_DAEMON_URL", async () => {
		const { other } = prepare("explicit");
		writeCommandScript(writerScript);
		const foreign = fakeDaemon(other);
		const own = fakeDaemon(workspace);
		try {
			const refused = await runCommand(writerScript, { SIGNET_DAEMON_URL: foreign.url }, [
				"secret",
				"put",
				"CLI_KEY",
				"v",
			]);
			expect(refused).toEqual({ code: 1, local: [] });
			expect(foreign.requests).toEqual([]);
			const routed = await runCommand(writerScript, { SIGNET_DAEMON_URL: own.url }, ["secret", "put", "CLI_KEY", "v"]);
			expect(routed).toEqual({ code: 0, local: [] });
			expect(own.requests.map((request) => [request.method, request.path])).toEqual([["POST", "/api/secrets/CLI_KEY"]]);
		} finally {
			foreign.stop();
			own.stop();
		}
	});
});
