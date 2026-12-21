import "../../../../../tests/support/connector-safety.js";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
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
import * as realOs from "node:os";
import { join } from "node:path";
import {
	connectHarness,
	connectedHarnesses,
	connectorRegistryKey,
	disconnectHarness,
	forgetConnection,
	recordConnection,
} from "@signet/connector-base";

mock.module("node:os", () => ({
	...realOs,
	default: { ...realOs, homedir: () => process.env.HOME ?? realOs.homedir() },
	homedir: () => process.env.HOME ?? realOs.homedir(),
}));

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
	root = mkdtempSync(join(realOs.tmpdir(), "signet-ledger-class-"));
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

afterAll(() => {
	mock.restore();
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
