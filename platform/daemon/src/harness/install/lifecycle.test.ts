import "../../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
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
	type BaseConnector,
	PendingRevokes,
	connectHarness,
	connectedHarnesses,
	connectorRegistryKey,
	disconnectHarness,
	forgetConnection,
	recordConnection,
} from "@signet/connector-base";
import { ConnectorRegistry } from "@signet/sdk/node";

const { HARNESS_INSTALLERS, createHarnessConnector } = await import("./registry");
const { runHarnessInstallWorker } = await import("./harness-install-worker");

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

const SIGNET_STATE = [".config/signet", ".config/signet/connector-locks", ".config/signet/connector-installs"];

function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (path: string): void => {
		const stat = lstatSync(path);
		const rel = path.slice(dir.length) || "/";
		if (stat.isSymbolicLink()) out[rel] = `link:${readlinkSync(path)}`;
		else if (stat.isDirectory()) {
			if (!SIGNET_STATE.some((state) => path === join(home, state))) out[rel] = "dir";
			for (const name of readdirSync(path)) if (!name.endsWith(".lock.tickets")) walk(join(path, name));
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

const harnesses = Object.keys(HARNESS_INSTALLERS);
const LOOKALIKES: Readonly<Record<string, string>> = {
	"home/.config/opencode/plugins/signet.mjs": "export default {};\n",
	"workspace/hooks/agent-memory/HOOK.md": "# mine\n",
	"workspace/hooks/agent-memory/handler.js": "export default 1;\n",
	"home/.codex/.tmp/signet-plugin-marketplace/.agents/plugins/marketplace.json": '{"name":"mine"}\n',
	"home/.gemini/GEMINI.md": "# mine\n",
};

async function connectorOf(id: string): Promise<BaseConnector> {
	const connector = await createHarnessConnector(id, {
		openclaw: { runtimePath: "legacy", configureWorkspace: false },
	});
	if (!connector) throw new Error(`missing ${id}`);
	return connector;
}

function signetTraces(): string[] {
	const text = (content: string): boolean =>
		/(?:hook|connector) (?:session-start|mcp)|"connector",\s*"mcp"/.test(content);
	return Object.entries(snapshot(home)).flatMap(([path, content]) => (text(content) ? [path] : []));
}

describe("every connector connects through the ledger and disconnects exactly", () => {
	const exact = harnesses.filter((id) => id !== "hermes-agent");
	test.each(exact)("%s leaves the harness home byte-identical after connect and disconnect", async (id) => {
		for (const path of Object.keys(USER_FILES))
			if (path.endsWith("json"))
				writeFileSync(join(home, path), JSON.stringify(JSON.parse(readFileSync(join(home, path), "utf-8")), null, 7));
		const before = snapshot(home);
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		await connectHarness(connector, workspace);
		expect(connector.isInstalled()).toBe(true);
		await disconnectHarness(connector, workspace);
		expect(snapshot(home)).toEqual(before);
	});

	test.each(harnesses)("%s undoes a failed first connect without touching the user's files", async (id) => {
		for (const [path, content] of Object.entries(LOOKALIKES)) {
			mkdirSync(join(root, path, ".."), { recursive: true });
			writeFileSync(join(root, path), content);
		}
		const before = snapshot(root);
		const connector = await connectorOf(id);
		const attempt = connectHarness(connector, workspace, undefined, async () => {
			throw new Error("injected failure");
		});
		await expect(attempt).rejects.toThrow("injected failure");
		expect(snapshot(root)).toEqual(before);
	});

	test.each(harnesses)("%s keeps edits made after connect and still removes every Signet entry", async (id) => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		const edited = Object.keys(USER_FILES).filter((path) => path.endsWith("json"));
		for (const path of edited) {
			const config: unknown = JSON.parse(readFileSync(join(home, path), "utf-8"));
			writeFileSync(join(home, path), JSON.stringify(Object.assign({ mine: path }, config)));
		}
		await connectHarness(connector, workspace);
		await disconnectHarness(connector, workspace);
		for (const path of edited) expect(JSON.parse(readFileSync(join(home, path), "utf-8"))).toHaveProperty("mine", path);
		expect(signetTraces()).toEqual([]);
	});

	test.each(harnesses)("%s disconnects an install made before the ledger existed", async (id) => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		rmSync(join(home, ".config", "signet", "connector-installs"), { recursive: true });
		await connectHarness(connector, workspace);
		await disconnectHarness(connector, workspace);
		expect(connector.isInstalled()).toBe(false);
		expect(signetTraces()).toEqual([]);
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

describe("harness homes", () => {
	test("one workspace connected in two harness homes disconnects one at a time", async () => {
		const before = snapshot(home);
		const [first, second] = [join(home, "xdg-one"), join(home, "xdg-two")];
		const opencode = await createHarnessConnector("opencode");
		if (!opencode) throw new Error("missing opencode");
		const plugin = join(second, "opencode", "plugins", "signet.mjs");
		mkdirSync(join(plugin, ".."), { recursive: true });
		writeFileSync(plugin, "export default {};\n");
		process.env.XDG_CONFIG_HOME = first;
		await connectHarness(opencode, workspace);
		const installed = snapshot(first);
		process.env.XDG_CONFIG_HOME = second;
		await connectHarness(opencode, workspace);
		await disconnectHarness(opencode, workspace);
		expect(readFileSync(plugin, "utf-8")).toBe("export default {};\n");
		expect(snapshot(first)).toEqual(installed);
		process.env.XDG_CONFIG_HOME = first;
		await disconnectHarness(opencode, workspace);
		rmSync(second, { recursive: true });
		expect(snapshot(home)).toEqual(before);
	});

	test("an unreadable ledger stops with the file to move away, and moving it recovers", async () => {
		const opencode = await createHarnessConnector("opencode");
		if (!opencode) throw new Error("missing opencode");
		await connectHarness(opencode, workspace);
		const file = join(home, ".config", "signet", "connector-installs", opencode.installId(), "ledger.json");
		writeFileSync(file, "{broken");
		await expect(connectHarness(opencode, workspace)).rejects.toThrow(file);
		await expect(disconnectHarness(opencode, workspace)).rejects.toThrow(file);
		rmSync(file);
		await disconnectHarness(opencode, workspace);
		expect(opencode.isInstalled()).toBe(false);
	});
});

describe("connection record", () => {
	test("a connect that cannot be recorded is undone", async () => {
		mkdirSync(join(home, ".config", "signet"), { recursive: true, mode: 0o700 });
		writeFileSync(join(home, ".config", "signet", "connectors.json"), "{broken", { mode: 0o600 });
		const before = snapshot(home);
		await expect(runHarnessInstallWorker({ id: "kimi", workspace })).rejects.toThrow();
		expect(snapshot(home)).toEqual(before);
	});

	test("a dashboard disconnect queues the issued key for revocation", async () => {
		const keyFile = join(home, "issued.key");
		writeFileSync(keyFile, "secret", { mode: 0o600 });
		await runHarnessInstallWorker({ id: "kimi", workspace });
		await new ConnectorRegistry().set("kimi", { url: "http://127.0.0.1:9", keyFile, keyId: "key-1" });
		await runHarnessInstallWorker({ id: "kimi", workspace, action: "disconnect" });
		expect(await new PendingRevokes({}).read()).toEqual([
			{ harness: "kimi", url: "http://127.0.0.1:9", keyId: "key-1" },
		]);
		expect(existsSync(keyFile)).toBe(false);
		expect(await new ConnectorRegistry().read()).toEqual({});
	});

	test("a recorded harness whose integration is gone is not connected", async () => {
		await recordConnection("kimi", { env: process.env }, { url: "http://127.0.0.1:9" });
		expect(await connectedHarnesses([], (id) => createHarnessConnector(id), { env: process.env })).toEqual([]);
	});
});
