import "../../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectHarness,
	connectedHarnesses,
	connectorRegistryKey,
	disconnectHarness,
	forgetConnection,
	recordConnection,
} from "@signet/connector-base";

const { HARNESS_INSTALLERS, createHarnessConnector } = await import("./registry");

const saved = { ...process.env };
let root = "";
let home = "";
let workspace = "";

const USER_FILES: Readonly<Record<string, string>> = {
	".claude/settings.json": '{"model":"opus"}\n',
	".claude.json": '{"theme":"dark"}\n',
	".codex/config.toml": 'model = "o3"\n',
	".gemini/settings.json": '{"theme":"dark"}\n',
	".config/opencode/opencode.json": '{"provider":{}}\n',
	".kimi/config.toml": "default_model = 'k'\n",
	".forge/.mcp.json": '{"mcpServers":{"other":{"command":"x"}}}\n',
	".openclaw/openclaw.json": '{"agents":{}}\n',
	".config/muse/settings.json": '{"schema_version":1}\n',
	".hermes/config.yaml": "model: test\n",
};

function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (path: string): void => {
		const stat = lstatSync(path);
		const rel = path.slice(dir.length) || "/";
		if (stat.isSymbolicLink()) out[rel] = `link:${readlinkSync(path)}`;
		else if (stat.isDirectory()) {
			out[rel] = "dir";
			for (const name of readdirSync(path)) walk(join(path, name));
		} else out[rel] = readFileSync(path, "utf-8");
	};
	walk(dir);
	return out;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "signet-ledger-class-"));
	home = join(root, "home");
	workspace = join(root, "workspace");
	for (const [path, content] of Object.entries(USER_FILES)) {
		mkdirSync(join(home, path, ".."), { recursive: true });
		writeFileSync(join(home, path), content);
	}
	mkdirSync(join(workspace, "skills", "recall"), { recursive: true });
	writeFileSync(join(workspace, "agent.yaml"), "name: test\nidentity:\n  mode: managed\n");
	for (const name of ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"])
		writeFileSync(join(workspace, name), `# ${name}\n`);
	writeFileSync(join(workspace, "MEMORY.md"), "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n");
	process.env.HOME = home;
	process.env.SIGNET_CODEX_DISABLE_NATIVE_PLUGIN = "1";
	process.env.XDG_CONFIG_HOME = join(home, ".config");
	process.env.XDG_DATA_HOME = join(home, ".local", "share");
	process.env.OPENCLAW_CONFIG_PATH = join(home, ".openclaw", "openclaw.json");
	process.env.HERMES_HOME = join(home, ".hermes");
	for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_SHARE_DIR", "FORGE_CONFIG", "PI_CODING_AGENT_DIR"])
		delete process.env[key];
});

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
	rmSync(root, { recursive: true, force: true });
});

const harnesses = Object.keys(HARNESS_INSTALLERS).filter((id) => id !== "hermes-agent");

describe("every connector connects through the ledger and disconnects exactly", () => {
	test.each(harnesses)("%s leaves the harness home byte-identical after connect and disconnect", async (id) => {
		const before = snapshot(home);
		const connector = await createHarnessConnector(id, {
			openclaw: { runtimePath: "legacy", configureWorkspace: false },
		});
		if (!connector) throw new Error(`missing ${id}`);
		await connectHarness(connector, workspace);
		expect(connector.isInstalled()).toBe(true);
		await disconnectHarness(connector, workspace);
		expect(snapshot(home)).toEqual(before);
	});

	test.each(["gemini", "forge", "opencode"])(
		"%s identity projection redacts credentials and never replaces a user file",
		async (id) => {
			const connector = await createHarnessConnector(id);
			const target = connector?.identityTarget();
			if (!connector || !target) throw new Error(`missing ${id}`);
			await connectHarness(connector, workspace);
			const projected = readFileSync(target, "utf-8");
			expect(projected).toStartWith("# AUTO-GENERATED from ");
			expect(projected).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
			await disconnectHarness(connector, workspace);
			writeFileSync(target, "# mine\n");
			const result = await connectHarness(connector, workspace);
			expect(readFileSync(target, "utf-8")).toBe("# mine\n");
			expect(result.warnings?.some((warning) => warning.includes(target))).toBe(true);
			await disconnectHarness(connector, workspace);
			expect(readFileSync(target, "utf-8")).toBe("# mine\n");
		},
	);
});

describe("connection state", () => {
	test("a disconnected harness listed in agent.yaml is not reconnected by refresh", async () => {
		const create = (id: string) => createHarnessConnector(id);
		const gemini = await create("gemini");
		if (!gemini) throw new Error("missing gemini");
		await connectHarness(gemini, workspace);
		await recordConnection(connectorRegistryKey("gemini"), { env: process.env }, { url: "http://127.0.0.1:9" });
		expect(await connectedHarnesses(["gemini"], create, { env: process.env })).toEqual(["gemini"]);

		await disconnectHarness(gemini, workspace);
		await forgetConnection(connectorRegistryKey("gemini"), { env: process.env });

		expect(await connectedHarnesses(["gemini"], create, { env: process.env })).toEqual([]);
	});

	test("a harness installed by hand counts as connected once and is recorded", async () => {
		const create = (id: string) => createHarnessConnector(id);
		const kimi = await create("kimi");
		if (!kimi) throw new Error("missing kimi");
		await kimi.install(workspace);
		expect(await connectedHarnesses(["kimi", "gemini"], create, { env: process.env })).toEqual(["kimi"]);
		expect(JSON.parse(readFileSync(join(home, ".config", "signet", "connectors.json"), "utf-8"))).toHaveProperty(
			"kimi",
		);
	});

	test("a skipped required step fails connect and leaves nothing behind", async () => {
		writeFileSync(join(home, ".claude.json"), "{ not json");
		const before = snapshot(home);
		const claude = await createHarnessConnector("claude-code");
		if (!claude) throw new Error("missing claude-code");
		await expect(connectHarness(claude, workspace)).rejects.toThrow(/mcp/);
		expect(snapshot(home)).toEqual(before);
	});
});

describe("legacy signature cleanup defers to the ledger", () => {
	test("a generated GEMINI.md the user extended survives disconnect", async () => {
		const gemini = await createHarnessConnector("gemini");
		if (!gemini) throw new Error("missing gemini");
		await connectHarness(gemini, workspace);
		const target = join(home, ".gemini", "GEMINI.md");
		writeFileSync(target, `${readFileSync(target, "utf-8")}\nmy own note\n`);
		const result = await disconnectHarness(gemini, workspace);
		expect(readFileSync(target, "utf-8")).toContain("my own note");
		expect(result.filesRemoved).not.toContain(target);
		expect(result.kept).toContain(target);
	});

	test("pre-existing files Signet overwrote are restored and stay after disconnect", async () => {
		const plugin = join(home, ".config", "opencode", "plugins", "signet.mjs");
		const pi = join(home, ".config", "signet", "pi.json");
		mkdirSync(join(plugin, ".."), { recursive: true });
		mkdirSync(join(pi, ".."), { recursive: true });
		writeFileSync(plugin, "export default {};\n");
		const piConfig = `${JSON.stringify({ version: 1, agentDir: join(home, ".pi", "agent"), updatedAt: "earlier" }, null, 2)}\n`;
		writeFileSync(pi, piConfig);
		for (const id of ["opencode", "pi"]) {
			const connector = await createHarnessConnector(id);
			if (!connector) throw new Error(`missing ${id}`);
			await connectHarness(connector, workspace);
			await disconnectHarness(connector, workspace);
		}
		expect(readFileSync(plugin, "utf-8")).toBe("export default {};\n");
		expect(readFileSync(pi, "utf-8")).toBe(piConfig);
	});
});

describe("failed reconnect", () => {
	test("keeps the working skill link when the reconnect is rolled back", async () => {
		const kimi = await createHarnessConnector("kimi");
		if (!kimi) throw new Error("missing kimi");
		await connectHarness(kimi, workspace);
		const link = join(home, ".kimi", "skills");
		expect(readlinkSync(link)).toBe(join(workspace, "skills"));
		writeFileSync(join(home, ".kimi", "mcp.json"), "{ not json");
		await expect(connectHarness(kimi, workspace)).rejects.toThrow(/mcp/);
		expect(readlinkSync(link)).toBe(join(workspace, "skills"));
	});
});

describe("switching workspaces", () => {
	function second(): string {
		const other = join(root, "workspace-b");
		mkdirSync(join(other, "skills", "recall"), { recursive: true });
		for (const name of ["agent.yaml", "AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"])
			writeFileSync(join(other, name), readFileSync(join(workspace, name)));
		return other;
	}

	test("a failed switch leaves the user's file for the first workspace to restore", async () => {
		const plugin = join(home, ".config", "opencode", "plugins", "signet.mjs");
		mkdirSync(join(plugin, ".."), { recursive: true });
		writeFileSync(plugin, "export default {};\n");
		const other = second();
		const opencode = await createHarnessConnector("opencode");
		if (!opencode) throw new Error("missing opencode");
		await connectHarness(opencode, workspace);
		await expect(
			connectHarness(opencode, other, async () => {
				await opencode.install(other);
				throw new Error("injected failure");
			}),
		).rejects.toThrow("injected failure");
		await disconnectHarness(opencode, workspace);
		expect(readFileSync(plugin, "utf-8")).toBe("export default {};\n");
	});

	test("switching workspaces then disconnecting restores the original files exactly", async () => {
		const plugin = join(home, ".config", "opencode", "plugins", "signet.mjs");
		mkdirSync(join(plugin, ".."), { recursive: true });
		writeFileSync(plugin, "export default {};\n");
		const before = snapshot(home);
		const other = second();
		const opencode = await createHarnessConnector("opencode");
		if (!opencode) throw new Error("missing opencode");
		await connectHarness(opencode, workspace);
		await connectHarness(opencode, other);
		await disconnectHarness(opencode, other);
		expect(snapshot(home)).toEqual(before);
	});
});

describe("install pointer", () => {
	test("an install in another harness home is not the previous install", async () => {
		const other = join(root, "workspace-b");
		mkdirSync(join(other, "skills"), { recursive: true });
		for (const name of ["agent.yaml", "AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"])
			writeFileSync(join(other, name), readFileSync(join(workspace, name)));
		const first = join(home, "xdg-one");
		const second = join(home, "xdg-two");
		process.env.XDG_CONFIG_HOME = first;
		const opencode = await createHarnessConnector("opencode");
		if (!opencode) throw new Error("missing opencode");
		await connectHarness(opencode, workspace);
		const firstPlugin = readFileSync(join(first, "opencode", "plugins", "signet.mjs"), "utf-8");
		process.env.XDG_CONFIG_HOME = second;
		const plugin = join(second, "opencode", "plugins", "signet.mjs");
		mkdirSync(join(plugin, ".."), { recursive: true });
		writeFileSync(plugin, "export default {};\n");
		await connectHarness(opencode, other);
		await disconnectHarness(opencode, other);
		expect(readFileSync(plugin, "utf-8")).toBe("export default {};\n");
		expect(readFileSync(join(first, "opencode", "plugins", "signet.mjs"), "utf-8")).toBe(firstPlugin);
	});

	test("an unreadable pointer is replaced and reported, not fatal", async () => {
		const opencode = await createHarnessConnector("opencode");
		if (!opencode) throw new Error("missing opencode");
		await connectHarness(opencode, workspace);
		const dir = join(home, ".config", "signet", "connector-installs");
		const files = readdirSync(dir).filter((name) => name.startsWith("opencode"));
		expect(files.length).toBe(1);
		for (const name of files) writeFileSync(join(dir, name), "{broken");
		const first = await connectHarness(opencode, workspace);
		expect(first.warnings?.some((warning) => warning.includes("previous install"))).toBe(true);
		const second = await connectHarness(opencode, workspace);
		expect(second.warnings?.some((warning) => warning.includes("previous install"))).toBe(false);
	});
});
