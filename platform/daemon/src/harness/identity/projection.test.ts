import "../../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

	test.each([
		["listed in agent.yaml", "harnesses: [opencode]\n", true],
		["not listed there", "", false],
	])("an install from before the connection list, %s: refreshed %p", async (_name, listed, refreshed) => {
		await connect("opencode");
		rmSync(join(home, ".config", "signet"), { recursive: true });
		writeFileSync(join(workspace, "agent.yaml"), `name: test\nidentity:\n  mode: managed\n${listed}`);
		writeFileSync(join(workspace, "AGENTS.md"), "# edited instructions\n");

		await projectHarnessIdentities(workspace, notGenerated);

		const content = readFileSync(join(home, ".config", "opencode", "AGENTS.md"), "utf-8");
		expect(content.includes("# edited instructions")).toBe(refreshed);
	});

	test.each(["managed", "off"])(
		"an install without a record that another workspace made is left alone in %s mode",
		async (mode) => {
			await connect("opencode");
			rmSync(join(home, ".config", "signet"), { recursive: true });
			const target = join(home, ".config", "opencode", "AGENTS.md");
			const before = readFileSync(target, "utf-8");
			const other = join(root, "other-workspace");
			mkdirSync(other);
			writeFileSync(join(other, "agent.yaml"), `harnesses: [opencode]\nidentity:\n  mode: ${mode}\n`);
			writeFileSync(join(other, "AGENTS.md"), "# other instructions\n");

			const report = await projectHarnessIdentities(other, notGenerated);

			expect(report).toMatchObject({ written: [], removed: [], failed: [] });
			expect(readFileSync(target, "utf-8")).toBe(before);
		},
	);

	describe.each([
		["a file and its source", "# Auto-generated from {agents}\n# Source: {agents}\n"],
		["the workspace folder", "# Auto-generated from ~/.agents/ identity files\n# Source: {workspace}\n"],
		["the home folder", "# AUTO-GENERATED from ~/.agents/AGENTS.md by Signet\n"],
		["a title above", "# AGENTS.md\n# =====\n# AUTO-GENERATED from {agents} by Signet\n"],
	])("an older header that names %s", (_name, header) => {
		test.each(["managed", "off"])("belongs only to its own workspace in %s mode", async (mode) => {
			await connect("opencode");
			rmSync(join(home, ".config", "signet"), { recursive: true });
			const target = join(home, ".config", "opencode", "AGENTS.md");
			const own = join(root, "own workspace");
			const other = join(root, "other-workspace");
			symlinkSync(own, join(home, ".agents"));
			for (const path of [own, other]) {
				mkdirSync(path);
				writeFileSync(join(path, "agent.yaml"), `harnesses: [opencode]\nidentity:\n  mode: ${mode}\n`);
				writeFileSync(join(path, "AGENTS.md"), "# instructions\n");
			}
			const old = `${header.replaceAll("{agents}", join(own, "AGENTS.md")).replaceAll("{workspace}", own)}\n# old\n`;
			writeFileSync(target, old);

			await projectHarnessIdentities(other, notGenerated);
			expect(readFileSync(target, "utf-8")).toBe(old);

			const report = await projectHarnessIdentities(own, notGenerated);
			expect(mode === "managed" ? report.written : report.removed).toEqual([target]);
		});
	});

	test("a disconnected harness that is still listed in agent.yaml gets no identity file", async () => {
		await connect("opencode");
		const opencode = await createHarnessConnector("opencode");
		if (!opencode) throw new Error("missing opencode");
		await disconnectHarness(opencode, workspace);
		rmSync(join(home, ".config", "signet"), { recursive: true });
		writeFileSync(join(workspace, "agent.yaml"), "name: test\nharnesses: [opencode]\nidentity:\n  mode: managed\n");

		await projectHarnessIdentities(workspace, notGenerated);

		expect(existsSync(join(home, ".config", "opencode", "AGENTS.md"))).toBe(false);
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
		const report = await projectHarnessIdentities(other, notGenerated);
		expect(report.written).toEqual([]);
		expect(report.otherWorkspace).toEqual([{ harness: "gemini", path: join(home, ".gemini", "GEMINI.md") }]);
		expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf-8")).toBe(before);
	});
});
