import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root = "";
let home = "";
let workspace = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "signet-kimi-concurrent-"));
	home = join(root, "home");
	workspace = join(root, "workspace");
	mkdirSync(join(home, ".kimi"), { recursive: true });
	mkdirSync(join(workspace, "skills", "recall"), { recursive: true });
	writeFileSync(join(workspace, "agent.yaml"), "name: test\n");
	writeFileSync(join(home, ".kimi", "config.toml"), "default_model = 'k'\n");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function connector(action: "connect" | "disconnect"): string {
	const base = JSON.stringify(new URL("../../../../libs/connector-base/src/index.ts", import.meta.url).pathname);
	const kimi = JSON.stringify(new URL("./index.ts", import.meta.url).pathname);
	return `
import { existsSync } from "node:fs";
import { connectHarness, disconnectHarness } from ${base};
import { KimiConnector } from ${kimi};
const gate = ${JSON.stringify(join(root, "go"))};
while (!existsSync(gate)) await Bun.sleep(2);
const kimi = new KimiConnector();
${action === "connect" ? `await connectHarness(kimi, ${JSON.stringify(workspace)});` : `await disconnectHarness(kimi, ${JSON.stringify(workspace)});`}
`;
}

async function run(action: "connect" | "disconnect", count: number): Promise<void> {
	const children = Array.from({ length: count }, () =>
		Bun.spawn([process.execPath, "-e", connector(action)], {
			env: {
				...process.env,
				HOME: home,
				KIMI_SHARE_DIR: join(home, ".kimi"),
				KIMI_CODE_HOME: undefined,
				SIGNET_HOOK_COMMAND: "/opt/signet/bin/signet",
			},
			stdout: "pipe",
			stderr: "pipe",
		}),
	);
	await Bun.sleep(200);
	writeFileSync(join(root, "go"), "");
	const codes = await Promise.all(children.map((child) => child.exited));
	rmSync(join(root, "go"), { force: true });
	const errors = await Promise.all(children.map((child) => new Response(child.stderr).text()));
	expect({ codes, errors }).toEqual({ codes: codes.map(() => 0), errors: errors.map(() => "") });
}

test("two processes connecting at once leave a ledger that disconnects exactly", async () => {
	await run("connect", 2);
	await run("disconnect", 1);
	expect(readFileSync(join(home, ".kimi", "config.toml"), "utf-8")).toBe("default_model = 'k'\n");
	expect(existsSync(join(home, ".kimi", "mcp.json"))).toBe(false);
	expect(existsSync(join(home, ".kimi", "skills"))).toBe(false);
}, 30_000);
