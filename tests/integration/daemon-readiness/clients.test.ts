import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..");
const fixtureEntry = join(root, "platform/daemon/src/__tests__/migration-startup-daemon.ts");

async function unusedPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No test port");
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	return address.port;
}

async function status(url: string): Promise<number> {
	try {
		return (await fetch(url, { signal: AbortSignal.timeout(1000) })).status;
	} catch {
		return 0;
	}
}

let dir = "";
let workspace = "";
let endpoint = "";
let port = 0;
let child: ReturnType<typeof spawn> | undefined;
let output = "";

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-readiness-"));
	workspace = join(dir, "workspace");
	port = await unusedPort();
	endpoint = `http://127.0.0.1:${port}`;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: join(dir, "home"),
		SIGNET_PATH: workspace,
		SIGNET_WORKSPACE: workspace,
		SIGNET_PORT: String(port),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		SIGNET_DAEMON_URL: endpoint,
		SIGNET_DAEMON_ENTRYPOINT: "1",
		SIGNET_TELEMETRY_OPTOUT: "1",
		SIGNET_TEST_MIGRATION_STEPS: "80",
	};
	delete env.HERMES_HOME;
	delete env.CODEX_HOME;
	child = spawn(process.execPath, [fixtureEntry], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout?.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if ((await status(`${endpoint}/health/live`)) === 200 && (await status(`${endpoint}/health`)) === 503) {
			const body: unknown = await (await fetch(`${endpoint}/health/live`)).json();
			if (typeof body === "object" && body !== null && "status" in body && body.status === "migrating") return;
		}
		await Bun.sleep(100);
	}
	throw new Error(`daemon fixture never reached its migrating window\n${output}`);
}, 40_000);

afterAll(async () => {
	if (child?.pid !== undefined) {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
		}
	}
	rmSync(dir, { recursive: true, force: true });
});

test("clients treat a migrating daemon as alive and wait for its readiness", async () => {
	expect(await status(`${endpoint}/health`)).toBe(503);

	const cli = Bun.spawnSync(
		[process.execPath, join(root, "surfaces/cli/src/cli.ts"), "daemon", "status", "--path", workspace],
		{
			cwd: join(root, "surfaces/cli"),
			env: {
				...process.env,
				HOME: join(dir, "home"),
				SIGNET_PATH: workspace,
				SIGNET_PORT: String(port),
				SIGNET_HOST: "127.0.0.1",
				SIGNET_DAEMON_URL: endpoint,
				SIGNET_TELEMETRY_OPTOUT: "1",
				NO_COLOR: "1",
				FORCE_COLOR: "0",
			},
		},
	);
	const printed = `${cli.stdout.toString()}${cli.stderr.toString()}`;
	expect(printed).toContain("Daemon migrating");
	expect(printed).toContain("migrating the database");
	expect(printed).not.toContain("unresponsive");
	expect(printed).not.toContain("wedged");

	const { resolveAgentsDir } = await import("../../../platform/daemon/src/mcp-stdio-runtime");
	expect(await resolveAgentsDir(endpoint)).toBe(workspace);

	mock.module(join(root, "surfaces/desktop/src/paths"), () => ({
		bunPath: () => process.execPath,
		daemonEntry: () => join(dir, "missing-bundled-daemon.js"),
		daemonRoot: () => dir,
	}));
	const previousPort = process.env.SIGNET_PORT;
	const previousBase = process.env.SIGNET_DESKTOP_DAEMON_BASE_URL;
	process.env.SIGNET_PORT = String(port);
	try {
		const { DaemonManager } = await import("../../../surfaces/desktop/src/daemon-manager");
		const manager = new DaemonManager({
			workspacePath: workspace,
			runtimePaths: {
				bunPath: () => process.execPath,
				daemonEntry: () => join(dir, "missing-bundled-daemon.js"),
				daemonRoot: () => dir,
			},
		});
		const during = await manager.status();
		expect(during).toMatchObject({ running: true, ready: false, phase: "migrating" });
		const phases: string[] = [];
		const ready = await manager.ensureStarted({ onPhase: (state) => phases.push(state.phase) });
		expect(phases).toContain("migrating");
		expect(ready).toMatchObject({ running: true, ready: true, phase: "ready", mode: "attached", owned: false });
		expect(await status(`${endpoint}/health`)).toBe(200);
	} finally {
		if (previousPort === undefined) delete process.env.SIGNET_PORT;
		else process.env.SIGNET_PORT = previousPort;
		if (previousBase === undefined) delete process.env.SIGNET_DESKTOP_DAEMON_BASE_URL;
		else process.env.SIGNET_DESKTOP_DAEMON_BASE_URL = previousBase;
	}
}, 120_000);
