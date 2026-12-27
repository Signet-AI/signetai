import { afterEach, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const RUNTIME = join(import.meta.dir, "runtime.ts");
const LAUNCH_SPEC = join(import.meta.dir, "daemon-launch-spec.ts");

const FAKE_DAEMON = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const env = process.env;
const workspace = env.SIGNET_FAKE_WORKSPACE ?? env.SIGNET_PATH;
const port = Number(env.SIGNET_PORT);
const runtime = join(env.SIGNET_PATH, "runtime");
mkdirSync(runtime, { recursive: true });
appendFileSync(join(env.SIGNET_PATH, "launches"), JSON.stringify({ pid: process.pid, port }) + "\\n");
if (env.SIGNET_DAEMON_START_ATTEMPT_ID) {
	const record = {
		state: port === 3850 ? "error" : "running",
		pid: process.pid,
		version: "test",
		startAttemptId: env.SIGNET_DAEMON_START_ATTEMPT_ID,
		startedAt: new Date().toISOString(),
	};
	writeFileSync(join(runtime, "lifecycle.json"), JSON.stringify(record));
}
if (port === 3850) process.exit(1);
const readyAt = Date.now() + Number(env.SIGNET_FAKE_READY_AFTER_MS ?? 0);
const databaseReadyAt = Date.now() + Number(env.SIGNET_FAKE_DB_READY_AFTER_MS ?? 0);
const health = () => ({
	status: Date.now() < databaseReadyAt ? "degraded" : "healthy",
	pid: Number(env.SIGNET_FAKE_PID ?? process.pid),
	agentsDir: workspace,
	db: Date.now() >= databaseReadyAt,
	dbOwner: { state: env.SIGNET_FAKE_DB_STATE ?? "ready" },
});
setTimeout(() => {
	Bun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json(health()) });
	appendFileSync(join(env.SIGNET_PATH, "serving"), "yes");
}, readyAt - Date.now());
setInterval(() => {}, 1000);
`;

const FAKE_SYSTEMD_RUN = `
import { spawn } from "node:child_process";
const env = { PATH: process.env.PATH };
const command = process.argv.slice(2).filter((arg) => {
	const setting = /^--setenv=([^=]+)=([\\s\\S]*)$/.exec(arg);
	if (setting) env[setting[1]] = setting[2];
	return !arg.startsWith("--");
});
spawn(command[0], command.slice(1), { detached: true, stdio: "ignore", env }).unref();
`;

interface Fixture {
	readonly root: string;
	readonly workspace: string;
	readonly daemonPath: string;
	readonly port: number;
	readonly env: Record<string, string>;
}

const roots: string[] = [];
const children: ChildProcess[] = [];

async function freePort(): Promise<number> {
	return await new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") return reject(new Error("no ephemeral port"));
			server.close((error) => (error ? reject(error) : resolve(address.port)));
		});
	});
}

function launches(workspace: string): { readonly pid: number; readonly port: number }[] {
	const path = join(workspace, "launches");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

function isAlive(pid: number): boolean {
	try {
		return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
	} catch {
		return false;
	}
}

async function fixture(manager: "direct" | "systemd-run"): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "signet-start-"));
	roots.push(root);
	const workspace = join(root, "workspace");
	const bin = join(root, "bin");
	for (const dir of [join(workspace, "data"), bin, join(root, "home")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(workspace, "workspace-layout.json"), '{"version":2}');
	writeFileSync(join(workspace, "agent.yaml"), "configVersion: 9\n");
	writeFileSync(join(workspace, "data", "signet.db"), "");
	const daemonPath = join(root, "signet-daemon");
	writeFileSync(join(root, "daemon.mjs"), FAKE_DAEMON);
	writeFileSync(join(root, "systemd-run.mjs"), FAKE_SYSTEMD_RUN);
	writeFileSync(daemonPath, `#!/bin/sh\nexec "${process.execPath}" "${root}/daemon.mjs"\n`, { mode: 0o755 });
	writeFileSync(
		join(bin, "systemd-run"),
		manager === "direct"
			? "#!/bin/sh\nexit 1\n"
			: `#!/bin/sh\nexec "${process.execPath}" "${root}/systemd-run.mjs" "$@"\n`,
		{ mode: 0o755 },
	);
	const port = await freePort();
	return {
		root,
		workspace,
		daemonPath,
		port,
		env: {
			PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
			HOME: join(root, "home"),
			SIGNET_PATH: workspace,
			SIGNET_PORT: String(port),
		},
	};
}

function launchFake(target: Fixture, env: Record<string, string> = {}): ChildProcess {
	const child = spawn(target.daemonPath, [], {
		stdio: "ignore",
		env: { ...target.env, SIGNET_DAEMON_ENTRYPOINT: "1", ...env },
	});
	children.push(child);
	return child;
}

async function start(
	target: Fixture,
	options: { readonly runtime?: "compiled"; readonly env?: Record<string, string> } = {},
): Promise<{
	readonly started: boolean;
	readonly servingAtReturn: boolean;
	readonly databaseAtReturn?: boolean;
	readonly stderr: string;
}> {
	const request = { runtime: options.runtime, daemonPath: target.daemonPath };
	const script = `
		const { existsSync } = await import("node:fs");
		const { startDaemon } = await import(${JSON.stringify(RUNTIME)});
		const { resolveDaemonLaunchSpec } = await import(${JSON.stringify(LAUNCH_SPEC)});
		const spec = resolveDaemonLaunchSpec(process.env, ${JSON.stringify(request)});
		const started = await startDaemon(${JSON.stringify(target.workspace)}, spec);
		const servingAtReturn = existsSync(${JSON.stringify(join(target.workspace, "serving"))});
		const health = started ? await fetch("http://127.0.0.1:${target.port}/health").then((reply) => reply.json(), () => null) : null;
		console.log("RESULT " + JSON.stringify({ started, servingAtReturn, databaseAtReturn: health?.db }));
		process.exit(0);
	`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		env: { ...target.env, ...options.env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	const result = /^RESULT (.*)$/m.exec(stdout)?.[1];
	if (!result) throw new Error(`startDaemon returned no result: ${stdout}\n${stderr}`);
	return { ...JSON.parse(result), stderr };
}

afterEach(() => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	for (const root of roots.splice(0)) {
		for (const { pid } of launches(join(root, "workspace"))) if (isAlive(pid)) process.kill(pid, "SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
});

describe.skipIf(process.platform !== "linux")("startDaemon reports the daemon it started", () => {
	for (const manager of ["direct", "systemd-run"] as const) {
		it(`launches on the caller's SIGNET_PORT through ${manager} (#2370)`, async () => {
			const target = await fixture(manager);
			const { started, stderr } = await start(target, { runtime: "compiled" });
			expect(launches(target.workspace).map(({ port }) => port)).toEqual([target.port]);
			expect(started, stderr).toBe(true);
		}, 30_000);
	}

	it("waits for an existing daemon process to become ready (#2498)", async () => {
		const target = await fixture("direct");
		launchFake(target, { SIGNET_FAKE_READY_AFTER_MS: "3000" });
		while (launches(target.workspace).length === 0) await Bun.sleep(20);
		const result = await start(target);
		expect(result).toMatchObject({ started: true, servingAtReturn: true });
		expect(launches(target.workspace)).toHaveLength(1);
	}, 30_000);

	it("fails when an existing daemon process never becomes live (#2498)", async () => {
		const target = await fixture("direct");
		launchFake(target, { SIGNET_FAKE_READY_AFTER_MS: "600000" });
		while (launches(target.workspace).length === 0) await Bun.sleep(20);
		const { started, stderr } = await start(target);
		expect(started).toBe(false);
		expect(stderr).toContain("stopped answering its liveness check");
	}, 30_000);

	it("waits until the launched daemon's database answers", async () => {
		const target = await fixture("direct");
		const env = { SIGNET_FAKE_DB_READY_AFTER_MS: "3000" };
		const result = await start(target, { runtime: "compiled", env });
		expect(result).toMatchObject({ started: true, databaseAtReturn: true });
	}, 30_000);

	it("fails when the launched daemon's database owner failed", async () => {
		const target = await fixture("direct");
		const env = { SIGNET_FAKE_DB_READY_AFTER_MS: "600000", SIGNET_FAKE_DB_STATE: "failed" };
		const { started, stderr } = await start(target, { runtime: "compiled", env });
		expect(started).toBe(false);
		expect(stderr).toContain("failed to start");
	}, 30_000);

	it("rejects a daemon that serves another workspace on the configured port", async () => {
		const target = await fixture("direct");
		const other = await fixture("direct");
		launchFake(other, { SIGNET_PORT: String(target.port) });
		while (!existsSync(join(other.workspace, "serving"))) await Bun.sleep(20);
		const { started, stderr } = await start(target);
		expect(started).toBe(false);
		expect(stderr).toContain(`workspace ${other.workspace}`);
		expect(launches(target.workspace)).toEqual([]);
	}, 30_000);

	it("rejects and stops the launch when another process answers on its port", async () => {
		const target = await fixture("direct");
		const { started, stderr } = await start(target, {
			runtime: "compiled",
			env: { SIGNET_FAKE_PID: String(process.pid) },
		});
		expect(started).toBe(false);
		expect(stderr).toContain("launched daemon PID");
		expect(launches(target.workspace).filter(({ pid }) => isAlive(pid))).toEqual([]);
	}, 30_000);
});
