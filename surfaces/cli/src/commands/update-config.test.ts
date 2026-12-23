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

async function signet(root: string, ...args: string[]): Promise<string> {
	const child = Bun.spawn([process.execPath, join(repo, "surfaces/cli/src/cli.ts"), ...args], {
		cwd: repo,
		env: {
			...process.env,
			HOME: join(root, "home"),
			SIGNET_PATH: join(root, "workspace"),
			SIGNET_DAEMON_URL: "http://127.0.0.1:9",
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
	expect(code, stderr).toBe(0);
	return stdout;
}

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
