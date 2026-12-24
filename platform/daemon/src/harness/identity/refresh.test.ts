import "../../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectHarness, recordConnection } from "@signet/connector-base";

const { logger } = await import("../../runtime/logging/logger");
const { refreshIdentityFiles } = await import("./refresh");
const { createHarnessConnector } = await import("../install/registry");

const saved = { ...process.env };
let root = "";
let workspace = "";
let gemini = "";
let agent = "";

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "signet-refresh-"));
	workspace = join(root, "workspace");
	gemini = join(root, "home", ".gemini", "GEMINI.md");
	agent = join(workspace, "agents", "writer", "workspace", "AGENTS.md");
	mkdirSync(join(workspace, "agents", "writer"), { recursive: true });
	writeFileSync(join(workspace, "agent.yaml"), "name: test\nidentity:\n  mode: managed\n");
	for (const name of ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"])
		writeFileSync(join(workspace, name), "# first\n");
	process.env.HOME = join(root, "home");
	process.env.XDG_CONFIG_HOME = join(root, "home", ".config");
	const connector = await createHarnessConnector("gemini");
	if (!connector) throw new Error("missing gemini");
	await connectHarness(connector, workspace, undefined, () => recordConnection("gemini"));
	writeFileSync(join(workspace, "AGENTS.md"), "# edited\n");
});

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
	rmSync(root, { recursive: true, force: true });
});

async function failures(): Promise<string[]> {
	const log = spyOn(logger, "error");
	try {
		await refreshIdentityFiles(workspace);
		return log.mock.calls.map(([, message]) => message);
	} finally {
		log.mockRestore();
	}
}

test("updates agent workspaces and harness identity files", async () => {
	await refreshIdentityFiles(workspace);
	expect(readFileSync(agent, "utf-8")).toContain("# edited");
	expect(readFileSync(gemini, "utf-8")).toContain("# edited");
});

test("harness files wait for the agent workspace sync", async () => {
	for (let i = 0; i < 200; i++) mkdirSync(join(workspace, "agents", `agent-${i}`));
	const log = spyOn(logger.sync, "harness");
	try {
		await refreshIdentityFiles(workspace);
		const names = log.mock.calls.map(([name]) => name);
		expect(names).toHaveLength(202);
		expect(names.indexOf("identity")).toBe(201);
	} finally {
		log.mockRestore();
	}
});

test("a failed agent workspace sync does not stop harness identity files", async () => {
	mkdirSync(join(workspace, "MEMORY.md"));
	expect(await failures()).toEqual(["Failed to sync agent workspaces"]);
	expect(readFileSync(gemini, "utf-8")).toContain("# edited");
});

test("a failed harness refresh does not stop agent workspaces", async () => {
	writeFileSync(join(root, "home", ".config", "signet", "connectors.json"), "{broken");
	expect(await failures()).toEqual(["Failed to refresh harness identity files"]);
	expect(readFileSync(agent, "utf-8")).toContain("# edited");
	expect(readFileSync(gemini, "utf-8")).toContain("# first");
});
