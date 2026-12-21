import "../../../../../tests/support/connector-safety.js";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as realOs from "node:os";
import { join } from "node:path";

mock.module("node:os", () => ({
	...realOs,
	default: { ...realOs, homedir: () => process.env.HOME ?? realOs.homedir() },
	homedir: () => process.env.HOME ?? realOs.homedir(),
}));

const { projectHarnessIdentities } = await import("./projection");

const saved = { ...process.env };
let root = "";
let home = "";
let workspace = "";
const notGenerated = async (): Promise<boolean> => false;

function connect(...harnesses: readonly string[]): void {
	mkdirSync(join(home, ".config", "signet"), { recursive: true });
	writeFileSync(
		join(home, ".config", "signet", "connectors.json"),
		JSON.stringify(Object.fromEntries(harnesses.map((id) => [id, { url: "http://127.0.0.1:9" }]))),
		{ mode: 0o600 },
	);
}

beforeEach(() => {
	root = mkdtempSync(join(realOs.tmpdir(), "signet-projection-"));
	home = join(root, "home");
	workspace = join(root, "custom-workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "agent.yaml"), "name: test\nidentity:\n  mode: managed\n");
	writeFileSync(join(workspace, "AGENTS.md"), "# custom workspace instructions\n");
	writeFileSync(join(workspace, "MEMORY.md"), "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n");
	process.env.HOME = home;
	process.env.XDG_CONFIG_HOME = join(home, ".config");
	for (const key of ["FORGE_CONFIG", "SIGNET_PATH"]) delete process.env[key];
});

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
	rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
	mock.restore();
});

describe("projectHarnessIdentities", () => {
	test("keeps Gemini and Forge identity files current from the configured workspace", async () => {
		connect("gemini", "forge");
		await projectHarnessIdentities(workspace, notGenerated);
		writeFileSync(join(workspace, "AGENTS.md"), "# edited instructions\n");

		const report = await projectHarnessIdentities(workspace, notGenerated);

		for (const path of [join(home, ".gemini", "GEMINI.md"), join(home, ".forge", "AGENTS.md")]) {
			expect(report.written).toContain(path);
			const content = readFileSync(path, "utf-8");
			expect(content).toContain("# edited instructions");
			expect(content).toContain(join(workspace, "AGENTS.md"));
			expect(content).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
		}
	});

	test("writes only connected harnesses and never replaces a user file", async () => {
		connect("opencode");
		mkdirSync(join(home, ".gemini"), { recursive: true });
		mkdirSync(join(home, ".config", "opencode"), { recursive: true });
		writeFileSync(join(home, ".config", "opencode", "AGENTS.md"), "# mine\n");

		const report = await projectHarnessIdentities(workspace, notGenerated);

		expect(existsSync(join(home, ".gemini", "GEMINI.md"))).toBe(false);
		expect(readFileSync(join(home, ".config", "opencode", "AGENTS.md"), "utf-8")).toBe("# mine\n");
		expect(report.userOwned).toEqual([join(home, ".config", "opencode", "AGENTS.md")]);
	});
});
