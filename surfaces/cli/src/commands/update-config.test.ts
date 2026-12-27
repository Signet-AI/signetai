import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRuntimeYaml } from "@signet/core";

const repo = join(import.meta.dir, "../../../..");
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function runSignet(root: string, args: readonly string[], daemonUrl = "http://127.0.0.1:9") {
	const child = Bun.spawn([process.execPath, join(repo, "surfaces/cli/src/cli.ts"), ...args], {
		cwd: repo,
		env: {
			...process.env,
			HOME: join(root, "home"),
			SIGNET_PATH: join(root, "workspace"),
			SIGNET_DAEMON_URL: daemonUrl,
			SIGNET_TELEMETRY_OPTOUT: "1",
			NO_COLOR: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, code };
}

async function signet(root: string, ...args: string[]): Promise<string> {
	const { stdout, stderr, code } = await runSignet(root, args);
	expect(code, stderr).toBe(0);
	return stdout;
}

it("exits non-zero with the reason when an offline update setting cannot be saved", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-update-config-"));
	roots.push(root);
	mkdirSync(join(root, "home"));
	mkdirSync(join(root, "workspace"));
	const { stdout, stderr, code } = await runSignet(root, ["update", "channel", "nightly"]);
	expect(code).not.toBe(0);
	expect(stderr).toContain("No Signet config file found");
	expect(stdout).not.toContain("Update channel set");
}, 60_000);

it("leaves agent.yaml alone when the daemon drops the connection after the request", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-update-config-"));
	roots.push(root);
	mkdirSync(join(root, "home"));
	mkdirSync(join(root, "workspace"));
	const file = join(root, "workspace", "agent.yaml");
	const before = "configVersion: 9\nupdates:\n  channel: stable\n";
	writeFileSync(file, before);
	let received = "";
	const daemon = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket, chunk) {
				received += chunk.toString();
				socket.terminate();
			},
		},
	});
	try {
		const url = `http://127.0.0.1:${daemon.port}`;
		const { stderr, code } = await runSignet(root, ["update", "channel", "nightly"], url);
		expect(received).toContain("/api/update/config");
		expect(code).not.toBe(0);
		expect(stderr).toContain("the daemon did not answer");
		expect(readFileSync(file, "utf8")).toBe(before);
	} finally {
		daemon.stop(true);
	}
}, 60_000);

describe("signet update channel keeps agent.yaml valid (#2569)", () => {
	for (const [endings, eol] of [
		["LF", "\n"],
		["CRLF", "\r\n"],
	] as const) {
		for (const [block, updates] of [
			["an existing", ["updates:", "  auto_install: false", "  check_interval: 21600", "  channel: stable"]],
			["no", []],
		] as const) {
			it(`with ${endings} endings and ${block} updates block`, async () => {
				const root = mkdtempSync(join(tmpdir(), "signet-update-config-"));
				roots.push(root);
				mkdirSync(join(root, "home"));
				mkdirSync(join(root, "workspace"));
				const file = join(root, "workspace", "agent.yaml");
				writeFileSync(file, ["configVersion: 9", ...updates, "agent:", "  name: Alpha", ""].join(eol));

				await signet(root, "update", "channel", "nightly");

				expect(parseRuntimeYaml(readFileSync(file, "utf8"))).toMatchObject({
					configVersion: 9,
					agent: { name: "Alpha" },
					updates: { channel: "nightly" },
				});
				expect(await signet(root, "update", "channel")).toContain("nightly");
			}, 60_000);
		}
	}
});
