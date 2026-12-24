import "../../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectHarness, disconnectHarness, recordConnection } from "@signet/connector-base";

const { projectHarnessIdentities } = await import("./projection");
const { HARNESS_INSTALLERS, createHarnessConnector } = await import("../install/registry");

const saved = { ...process.env };
let root = "";
let home = "";
let workspace = "";
const notGenerated = async (): Promise<boolean> => false;

async function connect(...harnesses: readonly string[]): Promise<void> {
	for (const id of harnesses) {
		const connector = await createHarnessConnector(id);
		if (!connector) throw new Error(`missing ${id}`);
		await connectHarness(connector, workspace, undefined, () => recordConnection(id));
	}
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "signet-projection-"));
	home = join(root, "home");
	workspace = join(root, "custom-workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "agent.yaml"), "name: test\nidentity:\n  mode: managed\n");
	writeFileSync(join(workspace, "AGENTS.md"), "# custom workspace instructions\n");
	writeFileSync(join(workspace, "MEMORY.md"), "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n");
	for (const name of ["SOUL.md", "IDENTITY.md", "USER.md"]) writeFileSync(join(workspace, name), `# ${name}\n`);
	process.env.HOME = home;
	process.env.XDG_CONFIG_HOME = join(home, ".config");
	for (const key of ["FORGE_CONFIG", "SIGNET_PATH"]) delete process.env[key];
});

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
	rmSync(root, { recursive: true, force: true });
});

describe("projectHarnessIdentities", () => {
	test("keeps Gemini and Forge identity files current from the configured workspace", async () => {
		await connect("gemini", "forge");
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
		mkdirSync(join(home, ".gemini"), { recursive: true });
		mkdirSync(join(home, ".config", "opencode"), { recursive: true });
		writeFileSync(join(home, ".config", "opencode", "AGENTS.md"), "# mine\n");
		await connect("opencode");
		await recordConnection("gemini");

		const report = await projectHarnessIdentities(workspace, notGenerated);

		expect(existsSync(join(home, ".gemini", "GEMINI.md"))).toBe(false);
		expect(readFileSync(join(home, ".config", "opencode", "AGENTS.md"), "utf-8")).toBe("# mine\n");
		expect(report.userOwned).toEqual([join(home, ".config", "opencode", "AGENTS.md")]);
	});

	test("a refreshed identity file is still Signet's to remove on disconnect", async () => {
		await connect("gemini");
		writeFileSync(join(workspace, "AGENTS.md"), "# edited instructions\n");
		await projectHarnessIdentities(workspace, notGenerated);
		const gemini = await createHarnessConnector("gemini");
		if (!gemini) throw new Error("missing gemini");
		const result = await disconnectHarness(gemini, workspace);
		expect(result.kept).toEqual([]);
		expect(existsSync(join(home, ".gemini", "GEMINI.md"))).toBe(false);
	});

	test("one failing target or memory check does not stop the others", async () => {
		await connect("gemini", "forge");
		rmSync(join(home, ".gemini", "GEMINI.md"));
		mkdirSync(join(home, ".gemini", "GEMINI.md"));
		writeFileSync(join(workspace, "AGENTS.md"), "# edited instructions\n");
		const report = await projectHarnessIdentities(workspace, async () => {
			throw new Error("owner deadline");
		});
		expect(report.failed).toEqual([join(home, ".gemini", "GEMINI.md")]);
		expect(report.omitted).toEqual(["MEMORY.md"]);
		expect(report.written).toEqual([join(home, ".forge", "AGENTS.md")]);
		expect(readFileSync(join(home, ".forge", "AGENTS.md"), "utf-8")).not.toContain("## MEMORY");
	});

	test("a connector that cannot load does not stop the others", async () => {
		await connect("gemini", "forge");
		writeFileSync(join(workspace, "AGENTS.md"), "# edited instructions\n");
		const load = spyOn(HARNESS_INSTALLERS, "gemini").mockRejectedValue(new Error("not built"));
		try {
			const report = await projectHarnessIdentities(workspace, notGenerated);
			expect(report.failed).toEqual(["gemini"]);
			expect(report.written).toEqual([join(home, ".forge", "AGENTS.md")]);
		} finally {
			load.mockRestore();
		}
	});

	test("another workspace's install is left alone", async () => {
		await connect("gemini");
		const before = readFileSync(join(home, ".gemini", "GEMINI.md"), "utf-8");
		const other = join(root, "other-workspace");
		mkdirSync(other);
		writeFileSync(join(other, "AGENTS.md"), "# other instructions\n");
		expect((await projectHarnessIdentities(other, notGenerated)).written).toEqual([]);
		expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf-8")).toBe(before);
	});
});
