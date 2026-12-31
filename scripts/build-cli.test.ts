import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "../platform/core/binding/index";
import { resolveWorkspaceLayout } from "../platform/core/src/workspace-layout";
import { acquireSingleInstanceLock, releaseSingleInstanceLock } from "../tests/support/legacy-startup-lock";
import { reserveClosedPort } from "../tests/support/reserve-port";
import { buildHermeticEnvironment } from "./run-hermetic-tests";

const root = join(import.meta.dir, "..");
const cli = join(root, "surfaces/cli/dist/cli.js");

beforeAll(() => {
	const build = spawnSync(process.execPath, [join(import.meta.dir, "build-cli.ts")], {
		cwd: root,
		encoding: "utf8",
	});
	expect(build.status, build.stderr).toBe(0);
}, 60_000);

test("the complete CLI JavaScript starts in Node without loading Bun-only services", () => {
	const result = spawnSync("node", [cli, "--help"], {
		cwd: root,
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain("Usage: signet");
});

test("setup under Node creates the database, and stops only for a real holder (#2502)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-node-setup-"));
	const workspace = join(directory, "workspace");
	const env = { ...buildHermeticEnvironment(process.env, directory), SIGNET_TELEMETRY_OPTOUT: "1" };
	const origin = `http://127.0.0.1:${await reserveClosedPort()}`;
	const setup = (...flags: readonly string[]) =>
		spawnSync(
			"node",
			[
				cli,
				"setup",
				"--local",
				"--path",
				workspace,
				"--non-interactive",
				"--skip-git",
				"--embedding-provider",
				"none",
				"--extraction-provider",
				"none",
				"--allow-unprotected-workspace",
				"--disable-graphiq",
				...flags,
			],
			{ cwd: directory, encoding: "utf8", env },
		);
	try {
		const fresh = setup("--identity-mode", "off", "--remote-url", origin);
		expect(fresh.status, `${fresh.stdout}${fresh.stderr}`).toBe(0);
		const layout = resolveWorkspaceLayout(workspace);
		const now = new Date().toISOString();
		const handle = open(layout.database, { networkFilesystem: false, readonly: true, now });
		expect(handle.connection().query("SELECT max(version) version FROM schema_migrations").get()).toEqual({
			version: expect.any(Number),
		});
		handle.close();

		rmSync(join(workspace, "agent.yaml"));
		const daemon = acquireSingleInstanceLock(join(layout.runtime, "daemon.lock"));
		if (daemon === null) throw new Error("setup kept the startup lock");
		try {
			const refused = setup();
			expect(refused.status).toBe(1);
			expect(refused.stderr).toContain("A Signet daemon is using");
		} finally {
			releaseSingleInstanceLock(daemon);
		}
		expect(existsSync(join(workspace, "agent.yaml"))).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);
