import "../../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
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

function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (path: string): void => {
		const stat = lstatSync(path);
		const rel = path.slice(dir.length) || "/";
		if (stat.isSymbolicLink()) out[rel] = `link:${readlinkSync(path)}`;
		else if (stat.isDirectory()) {
			if (path.startsWith(join(home, ".config", "signet", "connector-"))) return;
			if (path !== join(home, ".config", "signet")) out[rel] = "dir";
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
	process.env.SIGNET_DAEMON_URL = "http://127.0.0.1:9";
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
	"home/.config/opencode/memory.mjs": "export const mine = 1;\n",
	"home/.config/opencode/plugins/signet.mjs": "export default { url: process.env.SIGNET_DAEMON_URL };\n",
	"home/.config/opencode/plugins/.signet-api-key": "my own note\n",
	"home/.config/opencode/AGENTS.md": "# mine\n",
	"home/.claude/CLAUDE.md": "# mine\n",
	"home/.forge/AGENTS.md": "# mine\n",
	"home/.gemini/GEMINI.md": "# mine\n",
	"home/.codex/hooks.json": '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"mine"}]}]}}\n',
	"home/.codex/.tmp/signet-plugin-marketplace/.agents/plugins/marketplace.json": '{"name":"mine"}\n',
	"home/.codex/.tmp/signet-plugin-marketplace/runtime/mine.cmd": "echo mine\n",
	"home/.kimi/mcp.json": '{"mcpServers":{"signet":{"command":"ring-tool"}}}\n',
	"home/.openclaw/extensions/mine/index.js": "export default 1;\n",
	"home/.hermes/.env": "MINE=1\n",
	"home/.hermes/plugins/signet/notes.txt": "mine\n",
	"workspace/hooks/agent-memory/HOOK.md": "# mine\n",
	"workspace/hooks/agent-memory/handler.js": "export default 1;\n",
	"workspace/hooks/agent-memory/package.json": '{"name": "agent-memory","private":true}\n',
};

function writeLookalikes(): void {
	for (const [path, content] of Object.entries(LOOKALIKES)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), content);
	}
}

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

function ledgerFile(connector: BaseConnector): string {
	return join(home, ".config", "signet", "connector-installs", connector.installId(), "ledger.json");
}

const EDITED = Object.keys(USER_FILES).filter((path) => path.endsWith("json"));

interface History {
	readonly name: string;
	readonly run: (connector: BaseConnector) => Promise<void>;
}

const HISTORIES: readonly History[] = [
	{
		name: "connect, disconnect",
		run: async (connector) => {
			await connectHarness(connector, workspace);
			expect(connector.isConnected()).toBe(true);
			await disconnectHarness(connector, workspace);
		},
	},
	{
		name: "connect twice, disconnect",
		run: async (connector) => {
			await connectHarness(connector, workspace);
			await connectHarness(connector, workspace);
			await disconnectHarness(connector, workspace);
		},
	},
	{
		name: "disconnect twice",
		run: async (connector) => {
			await connectHarness(connector, workspace);
			await disconnectHarness(connector, workspace);
			expect(await disconnectHarness(connector, workspace)).toEqual({ filesRemoved: [], configsPatched: [], kept: [] });
		},
	},
	{
		name: "failed connect",
		run: async (connector) => {
			const attempt = connectHarness(connector, workspace, undefined, async () => {
				throw new Error("injected failure");
			});
			await expect(attempt).rejects.toThrow("injected failure");
			expect(existsSync(ledgerFile(connector))).toBe(false);
		},
	},
	{
		name: "disconnect without ever connecting",
		run: async (connector) => {
			await disconnectHarness(connector, workspace);
		},
	},
];

describe("the person's files survive every connector", () => {
	const table = harnesses.flatMap((id) => HISTORIES.map(({ name, run }) => [id, name, run] as const));
	test.each(table)("%s: %s leaves every file byte-identical", async (id, _name, run) => {
		writeLookalikes();
		const before = snapshot(root);
		const connector = await connectorOf(id);
		await run(connector);
		expect(snapshot(root)).toEqual(before);
		expect(connector.isConnected()).toBe(false);
	});

	test.each(harnesses)("%s: edits after connect survive two disconnects", async (id) => {
		writeLookalikes();
		const before = snapshot(root);
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		for (const path of EDITED) {
			const config: unknown = JSON.parse(readFileSync(join(home, path), "utf-8"));
			writeFileSync(join(home, path), JSON.stringify(Object.assign({ mine: path }, config)));
		}
		await disconnectHarness(connector, workspace);
		expect(signetTraces()).toEqual([]);
		const once = snapshot(root);
		for (const path of EDITED) expect(JSON.parse(once[`/home/${path}`] ?? "")).toHaveProperty("mine", path);
		for (const path of Object.keys(LOOKALIKES)) expect(once[`/${path}`]).toBe(before[`/${path}`]);
		await disconnectHarness(connector, workspace);
		expect(snapshot(root)).toEqual(once);
	});

	test.each(harnesses)("%s: an install from before the ledger is removed and nothing else is", async (id) => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		rmSync(join(home, ".config", "signet", "connector-installs"), { recursive: true });
		const mine: Readonly<Record<string, string>> = {
			"home/.config/opencode/memory.mjs": "export const mine = 1;\n",
			"home/.codex/.tmp/signet-plugin-marketplace/mine.txt": "mine\n",
			"home/.hermes/plugins/signet/notes.txt": "mine\n",
			"workspace/hooks/agent-memory/mine.js": "export default 1;\n",
		};
		for (const [path, content] of Object.entries(mine)) {
			mkdirSync(join(root, path, ".."), { recursive: true });
			writeFileSync(join(root, path), content);
		}
		await connectHarness(connector, workspace);
		await disconnectHarness(connector, workspace);
		expect(connector.isInstalled()).toBe(false);
		expect(signetTraces()).toEqual([]);
		const after = snapshot(root);
		for (const [path, content] of Object.entries(mine)) expect(after[`/${path}`]).toBe(content);
	});

	test.each(harnesses)("%s: a failed connect puts an install from before the ledger back", async (id) => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		rmSync(join(home, ".config", "signet", "connector-installs"), { recursive: true });
		const before = snapshot(root);
		const attempt = connectHarness(connector, workspace, undefined, async () => {
			throw new Error("injected failure");
		});
		await expect(attempt).rejects.toThrow("injected failure");
		expect(snapshot(root)).toEqual(before);
		expect(connector.isConnected()).toBe(true);
	});
});

describe("an install from before the ledger", () => {
	test.each([
		["claude-code", ".claude"],
		["codex", ".codex"],
		["forge", ".forge"],
		["gemini", ".gemini"],
		["kimi", ".kimi"],
		["opencode", ".config/opencode"],
	])("%s: a link to a skill deleted since goes, a broken link elsewhere stays", async (id, dir) => {
		const skills = join(home, dir, "skills");
		mkdirSync(skills, { recursive: true });
		symlinkSync(join(workspace, "skills", "deleted"), join(skills, "deleted"));
		symlinkSync(join(root, "elsewhere", "mine"), join(skills, "mine"));
		await disconnectHarness(await connectorOf(id), workspace);
		expect(readdirSync(skills)).toEqual(["mine"]);
	});

	test.each([
		["claude-code", ".claude.json"],
		["codex", ".codex/config.toml"],
		["forge", ".forge/.mcp.json"],
		["gemini", ".gemini/settings.json"],
		["kimi", ".kimi/mcp.json"],
		["muse-code", ".config/muse/settings.json"],
		["opencode", ".config/opencode/opencode.json"],
	])("%s: connect keeps the environment added to Signet's MCP entry", async (id, path) => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		const config = join(home, path);
		const text = readFileSync(config, "utf-8");
		if (path.endsWith("toml")) writeFileSync(config, `${text}\n[mcp_servers.signet.env]\nCUSTOM = "keep"\n`);
		else {
			const json = JSON.parse(text);
			const entry = (json.mcpServers ?? json.mcp_servers ?? json.mcp).signet;
			const key = id === "opencode" ? "environment" : "env";
			entry[key] = { ...entry[key], CUSTOM: "keep" };
			writeFileSync(config, JSON.stringify(json));
		}
		rmSync(join(home, ".config", "signet", "connector-installs"), { recursive: true });
		await connectHarness(connector, workspace);
		expect(readFileSync(config, "utf-8")).toMatch(/CUSTOM"?\s*[:=]\s*["']keep["']/);
	});

	test("openclaw: hook files an older version wrote do not come back", async () => {
		const openclaw = await connectorOf("openclaw");
		await connectHarness(openclaw, workspace);
		const hooks = join(workspace, "hooks", "agent-memory");
		for (const name of ["HOOK.md", "handler.js", "MIGRATION.md"])
			writeFileSync(join(hooks, name), `${readFileSync(join(hooks, name), "utf-8")}\n// older\n`);
		rmSync(join(home, ".config", "signet", "connector-installs"), { recursive: true });
		await connectHarness(openclaw, workspace);
		await disconnectHarness(openclaw, workspace);
		expect(existsSync(hooks)).toBe(false);
	});
});

const MINE = { command: "/opt/personal-signet-helper", args: ["--mine"] };
const OWN_ENTRIES: Readonly<Record<string, string>> = {
	".claude.json": JSON.stringify({ mcpServers: { signet: MINE } }),
	".gemini/settings.json": JSON.stringify({ mcpServers: { signet: MINE } }),
	".forge/.mcp.json": JSON.stringify({ mcpServers: { signet: MINE } }),
	".kimi/mcp.json": JSON.stringify({ mcpServers: { signet: MINE } }),
	".config/muse/settings.json": JSON.stringify({ schema_version: 1, mcp_servers: { signet: MINE } }),
	".config/opencode/opencode.json": JSON.stringify({
		plugin: ["./plugins/signet.mjs"],
		mcp: { signet: { type: "local", command: [MINE.command] } },
		agent: { "signet-pipeline": { description: "mine" } },
	}),
	".config/opencode/plugins/signet.mjs": "export default {};\n",
	".openclaw/openclaw.json": JSON.stringify({ plugins: { slots: { memory: "mine" } } }),
	".codex/config.toml":
		'[mcp_servers.signet]\ncommand = "/opt/personal-signet-helper"\n\n# mine\n[profiles.x]\nmodel = "o3"\n',
	".hermes/config.yaml": "model: test\nmemory:\n  provider: other\n",
	".hermes/.env": "MINE=1\n\n\nSIGNET_DAEMON_URL=http://mine.invalid\nSIGNET_TOKEN=***",
};
const EDITS: Readonly<Record<string, (text: string) => string>> = {
	".codex/config.toml": (text) => `edited = true\n${text}`,
	".hermes/config.yaml": (text) => `edited: true\n${text}`,
	".hermes/.env": (text) => `EDITED=1\n${text}`,
	".config/opencode/plugins/signet.mjs": (text) => text,
};

function writeOwnEntries(): void {
	for (const [path, content] of Object.entries(OWN_ENTRIES)) {
		mkdirSync(join(home, path, ".."), { recursive: true });
		writeFileSync(join(home, path), content);
	}
}

function parsed(path: string): unknown {
	const text = readFileSync(join(home, path), "utf-8");
	if (path.endsWith("json")) return JSON.parse(text);
	return path.endsWith(".toml") ? Bun.TOML.parse(text) : text.split("\n").filter(Boolean).sort();
}

describe("the person's own entries under Signet's names", () => {
	const histories = HISTORIES.map(({ name, run }) => [name, run] as const);
	test.each(harnesses.flatMap((id) => histories.map(([name, run]) => [id, name, run] as const)))(
		"%s: %s leaves them byte-identical",
		async (id, _name, run) => {
			writeOwnEntries();
			const before = snapshot(root);
			await run(await connectorOf(id));
			expect(snapshot(root)).toEqual(before);
		},
	);

	test.each(harnesses.flatMap((id) => [false, true].map((reconnect) => [id, reconnect] as const)))(
		"%s: they come back after the file was edited; reconnect=%s",
		async (id, reconnect) => {
			writeOwnEntries();
			const before = Object.keys(OWN_ENTRIES).map((path) => [path, parsed(path)] as const);
			const connector = await connectorOf(id);
			await connectHarness(connector, workspace);
			for (const path of Object.keys(OWN_ENTRIES)) {
				const text = readFileSync(join(home, path), "utf-8");
				const json = (): string => JSON.stringify({ edited: true, ...JSON.parse(text) });
				writeFileSync(join(home, path), EDITS[path]?.(text) ?? json());
			}
			if (reconnect) await connectHarness(connector, workspace);
			await disconnectHarness(connector, workspace);
			expect(signetTraces()).toEqual([]);
			for (const [path, original] of before) {
				const after = parsed(path);
				if (Array.isArray(original)) expect(after).toEqual(expect.arrayContaining(original));
				else expect(after).toMatchObject(Object(original));
			}
		},
	);
});

const UNREADABLE: Readonly<Record<string, readonly [string, string]>> = {
	"claude-code": [".claude.json", "{ not json"],
	codex: [".codex/config.toml", "[not valid\n"],
	forge: [".forge/.mcp.json", "{ not json"],
	gemini: [".gemini/settings.json", "{ not json"],
	"hermes-agent": [".hermes/config.yaml", "memory: [\n"],
	kimi: [".kimi/mcp.json", "{ not json"],
	"muse-code": [".config/muse/settings.json", "{ not json"],
	openclaw: [".openclaw/openclaw.json", "{ not json"],
	opencode: [".config/opencode/opencode.json", "{ not json"],
};

describe("a config Signet cannot read", () => {
	test.each(Object.entries(UNREADABLE))(
		"%s: disconnect refuses, then finishes once it is repaired",
		async (id, bad) => {
			const before = snapshot(root);
			const connector = await connectorOf(id);
			await connectHarness(connector, workspace);
			const path = join(home, bad[0]);
			const text = readFileSync(path, "utf-8");
			writeFileSync(path, bad[1] + text);
			await expect(disconnectHarness(connector, workspace)).rejects.toThrow(path);
			await expect(disconnectHarness(connector, workspace)).rejects.toThrow(path);
			expect(readFileSync(path, "utf-8")).toBe(bad[1] + text);
			writeFileSync(path, text);
			await disconnectHarness(connector, workspace);
			expect(snapshot(root)).toEqual(before);
		},
	);

	test.each(Object.entries(UNREADABLE))("%s: a repair that also edits gets the own entries back", async (id, bad) => {
		writeOwnEntries();
		const original = parsed(bad[0]);
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		const path = join(home, bad[0]);
		const text = readFileSync(path, "utf-8");
		writeFileSync(path, bad[1] + text);
		await expect(disconnectHarness(connector, workspace)).rejects.toThrow(path);
		writeFileSync(path, EDITS[bad[0]]?.(text) ?? JSON.stringify({ edited: true, ...JSON.parse(text) }));
		await disconnectHarness(connector, workspace);
		const after = parsed(bad[0]);
		if (Array.isArray(original)) expect(after).toEqual(expect.arrayContaining(original));
		else expect(after).toMatchObject(Object(original));
	});

	test("opencode: a retried disconnect still unregisters Signet's plugin", async () => {
		writeLookalikes();
		const connector = await connectorOf("opencode");
		await connectHarness(connector, workspace);
		const path = join(home, ".config", "opencode", "opencode.json");
		const text = readFileSync(path, "utf-8");
		writeFileSync(path, "{ not json");
		await expect(disconnectHarness(connector, workspace)).rejects.toThrow(path);
		writeFileSync(path, JSON.stringify({ edited: true, ...JSON.parse(text) }));
		await disconnectHarness(connector, workspace);
		expect(readFileSync(path, "utf-8")).not.toContain("signet");
	});

	test.each(Object.entries(UNREADABLE))(
		"%s: an install from before the ledger waits for the repair",
		async (id, bad) => {
			const connector = await connectorOf(id);
			await connectHarness(connector, workspace);
			rmSync(join(home, ".config", "signet", "connector-installs"), { recursive: true });
			const path = join(home, bad[0]);
			const text = readFileSync(path, "utf-8");
			writeFileSync(path, bad[1] + text);
			await expect(disconnectHarness(connector, workspace)).rejects.toThrow(path);
			writeFileSync(path, text);
			await disconnectHarness(connector, workspace);
			expect(connector.isInstalled()).toBe(false);
			expect(signetTraces()).toEqual([]);
			expect(readFileSync(path, "utf-8")).not.toContain("provider: signet");
		},
	);

	test("hermes-agent: a provider in a form Signet cannot edit is refused, not skipped", async () => {
		const connector = await connectorOf("hermes-agent");
		await connectHarness(connector, workspace);
		const path = join(home, ".hermes", "config.yaml");
		writeFileSync(path, "memory: { provider: signet }\n");
		await expect(disconnectHarness(connector, workspace)).rejects.toThrow(path);
	});
});

describe("what disconnect leaves", () => {
	test.skipIf(process.platform === "win32").each(harnesses)("%s: file modes come back", async (id) => {
		writeLookalikes();
		rmSync(join(home, ".hermes", ".env"));
		const files = Object.entries(snapshot(root)).flatMap(([path, content]) =>
			content !== "dir" && !content.startsWith("link:") ? [join(root, path)] : [],
		);
		for (const path of files) chmodSync(path, 0o664);
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		await connectHarness(connector, workspace);
		await disconnectHarness(connector, workspace);
		expect(files.filter((path) => (lstatSync(path).mode & 0o777) !== 0o664)).toEqual([]);
	});

	test.each(harnesses)("%s: every kept path is still there after later cycles", async (id) => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		for (const path of EDITED) writeFileSync(join(home, path), `${readFileSync(join(home, path), "utf-8")} `);
		const { kept = [] } = await disconnectHarness(connector, workspace);
		const bytes = kept.map((path) => readFileSync(path, "utf-8"));
		await disconnectHarness(connector, workspace);
		await connectHarness(connector, workspace);
		await disconnectHarness(connector, workspace);
		expect(kept.map((path) => readFileSync(path, "utf-8"))).toEqual(bytes);
	});
});

describe("disconnect names a workspace", () => {
	test("the dashboard worker refuses another workspace's install and changes nothing", async () => {
		await runHarnessInstallWorker({ id: "kimi", workspace });
		const before = snapshot(root);
		const other = join(root, "elsewhere");
		await expect(runHarnessInstallWorker({ id: "kimi", workspace: other, action: "disconnect" })).rejects.toThrow(
			workspace,
		);
		expect(snapshot(root)).toEqual(before);
		expect(await new ConnectorRegistry().read()).toHaveProperty("kimi");
	});

	test("the dashboard worker reports files it left in place", async () => {
		await runHarnessInstallWorker({ id: "gemini", workspace });
		const target = join(home, ".gemini", "GEMINI.md");
		writeFileSync(target, `${readFileSync(target, "utf-8")}my own note\n`);
		const result = await runHarnessInstallWorker({ id: "gemini", workspace, action: "disconnect" });
		expect(result.kept).toEqual([target]);
	});
});

describe("identity projection", () => {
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
		expect(await connectedHarnesses(harnesses, create, { env: process.env })).toEqual(["gemini"]);

		await disconnectHarness(gemini, workspace);
		await forgetConnection(connectorRegistryKey("gemini"), { env: process.env });

		expect(await connectedHarnesses(harnesses, create, { env: process.env })).toEqual([]);
	});

	test("a harness installed by hand counts as connected once and is recorded", async () => {
		const create = (id: string) => createHarnessConnector(id);
		const kimi = await create("kimi");
		if (!kimi) throw new Error("missing kimi");
		await kimi.install(workspace);
		expect(await connectedHarnesses(harnesses, create, { env: process.env })).toEqual(["kimi"]);
		expect(JSON.parse(readFileSync(join(home, ".config", "signet", "connectors.json"), "utf-8"))).toHaveProperty(
			"kimi",
		);
	});

	test("one unreadable install record does not hide the other harnesses", async () => {
		const create = (id: string) => createHarnessConnector(id);
		for (const id of ["gemini", "kimi"]) {
			const connector = await connectorOf(id);
			await connectHarness(connector, workspace);
			await recordConnection(connectorRegistryKey(id), { env: process.env });
		}
		for (const id of ["gemini", "pi"]) {
			const record = join(home, ".config", "signet", "connector-installs", (await connectorOf(id)).installId());
			mkdirSync(record, { recursive: true });
			writeFileSync(join(record, "ledger.json"), "{");
		}

		expect([...(await connectedHarnesses(harnesses, create, { env: process.env }))].sort()).toEqual(["gemini", "kimi"]);
		expect(connectHarness(await connectorOf("gemini"), workspace)).rejects.toThrow(
			"Cannot use the connector install record",
		);
	});

	test("a Hermes plugin copied in by hand counts as connected", async () => {
		const hermes = await connectorOf("hermes-agent");
		await connectHarness(hermes, workspace);
		rmSync(join(home, ".config", "signet"), { recursive: true });
		rmSync(join(home, ".hermes", "plugins", "signet", "signet.install.json"));
		expect(await connectedHarnesses(harnesses, (id) => createHarnessConnector(id), { env: process.env })).toEqual([
			"hermes-agent",
		]);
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

describe("the ledger decides alone", () => {
	test("a generated GEMINI.md the user extended survives disconnect", async () => {
		const gemini = await createHarnessConnector("gemini");
		if (!gemini) throw new Error("missing gemini");
		await connectHarness(gemini, workspace);
		const target = join(home, ".gemini", "GEMINI.md");
		writeFileSync(target, `${readFileSync(target, "utf-8")}\nmy own note\n`);
		const result = await disconnectHarness(gemini, workspace);
		expect(result.kept).toEqual([target]);
		const edited = readFileSync(target, "utf-8");
		expect(edited).toContain("my own note");
		await disconnectHarness(gemini, workspace);
		expect(readFileSync(target, "utf-8")).toBe(edited);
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

	test("a connect waits for another workspace's attempt, and its rollback spares the winner", async () => {
		const other = second();
		const before = snapshot(root);
		const kimi = await connectorOf("kimi");
		const installed = Promise.withResolvers<void>();
		const refused = connectHarness(kimi, workspace, undefined, async () => {
			installed.resolve();
			await Bun.sleep(300);
			throw new Error("refused");
		});
		await Promise.race([installed.promise, refused]);
		const winner = connectHarness(await connectorOf("kimi"), other);
		await expect(refused).rejects.toThrow("refused");
		await winner;
		expect(kimi.isConnected()).toBe(true);
		await disconnectHarness(kimi, other);
		expect(snapshot(root)).toEqual(before);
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

describe.each(harnesses)("%s: an install that cannot be read or reached", (id) => {
	test("a file in place of the install record stops connect and disconnect before any change", async () => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		const folder = join(ledgerFile(connector), "..");
		rmSync(folder, { recursive: true });
		writeFileSync(folder, "mine");
		const before = snapshot(root);
		await expect(disconnectHarness(connector, workspace)).rejects.toThrow(folder);
		await expect(connectHarness(connector, workspace)).rejects.toThrow(folder);
		expect(snapshot(root)).toEqual(before);
	});

	test("a file in place of the harness home survives two disconnects", async () => {
		const connector = await connectorOf(id);
		await connectHarness(connector, workspace);
		const folder = connector.installHome();
		if (folder === home) return;
		const modified = Object.fromEntries(
			Object.entries(USER_FILES).map(([path, text]) => [path, readFileSync(join(home, path), "utf-8") !== text]),
		);
		rmSync(folder, { recursive: true });
		writeFileSync(folder, "mine");
		const { kept } = await disconnectHarness(connector, workspace);
		expect(kept?.filter((path) => path.startsWith(`${folder}/`))).toEqual([]);
		const originals = Object.keys(USER_FILES).filter((path) => join(home, path).startsWith(`${folder}/`));
		const saved = kept?.map((path) => readFileSync(path, "utf-8")) ?? [];
		for (const path of originals) if (modified[path]) expect(saved).toContain(USER_FILES[path]);
		const before = snapshot(root);
		await disconnectHarness(connector, workspace);
		expect(snapshot(root)).toEqual(before);
		expect(readFileSync(folder, "utf-8")).toBe("mine");
	});
});

describe("a workspace behind a symlink", () => {
	test("connects by the link and disconnects by the real path", async () => {
		const link = join(root, "linked-workspace");
		symlinkSync(workspace, link);
		const before = snapshot(root);
		const kimi = await connectorOf("kimi");
		await connectHarness(kimi, link);
		expect(kimi.isConnected()).toBe(true);
		await disconnectHarness(kimi, workspace);
		expect(snapshot(root)).toEqual(before);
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
		expect(await connectedHarnesses(harnesses, (id) => createHarnessConnector(id), { env: process.env })).toEqual([]);
	});
});
