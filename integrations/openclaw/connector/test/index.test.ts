import "../../../../tests/support/connector-safety.js";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	writeFileSync,
	realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectHarness } from "@signet/connector-base";
import { configDirectory } from "@signet/core/private-state";
import { OpenClawConnector } from "../src/index";
import { ConnectorRegistry, writeKeyFile } from "../../../../libs/sdk/src/node";

let tmpRoot = "";
const envKeys = [
	"SIGNET_DAEMON_URL",
	"SIGNET_HOOK_COMMAND",
	"SIGNET_PATH",
	"SIGNET_API_KEY",
	"SIGNET_TOKEN",
	"SIGNET_RUNTIME_PATH",
	"OPENCLAW_CONFIG_PATH",
	"CLAWDBOT_CONFIG_PATH",
	"OPENCLAW_STATE_DIR",
	"CLAWDBOT_STATE_DIR",
	"OPENCLAW_STATE_HOME",
	"OPENCLAW_HOME",
	"CLAWDBOT_HOME",
	"MOLDBOT_HOME",
	"MOLTBOT_HOME",
	"XDG_CONFIG_HOME",
	"XDG_STATE_HOME",
	"HOME",
] as const;
const previousEnv = new Map<string, string | undefined>();

beforeEach(() => {
	tmpRoot = mkdtempSync(join(tmpdir(), "signet-openclaw-test-"));
	previousEnv.clear();
	for (const key of envKeys) {
		previousEnv.set(key, process.env[key]);
	}
	process.env.HOME = tmpRoot;
});

afterEach(() => {
	for (const key of envKeys) {
		const previous = previousEnv.get(key);
		if (previous === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = previous;
		}
	}

	if (tmpRoot) {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

it("legacy commands use the registry key through the canonical CLI transport", async () => {
	const secret = `sig_sk_${crypto.randomUUID()}`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.headers.get("authorization") !== `Bearer ${secret}`)
				return Response.json({ reason: "missing_credential" }, { status: 401 });
			expect(new URL(request.url).pathname).toBe("/api/hooks/recall");
			expect(await request.json()).toMatchObject({ harness: "openclaw", agentId: "alice", query: "fixture question" });
			return Response.json({ message: "fixture recall" });
		},
	});
	try {
		process.env.SIGNET_DAEMON_URL = server.url.origin;
		process.env.SIGNET_HOOK_COMMAND = JSON.stringify([
			process.execPath,
			join(import.meta.dir, "../../../../surfaces/cli/src/cli.ts"),
		]);
		process.env.SIGNET_PATH = join(tmpRoot, "agents");
		delete process.env.SIGNET_API_KEY;
		delete process.env.SIGNET_TOKEN;
		delete process.env.SIGNET_RUNTIME_PATH;
		const env = { HOME: tmpRoot };
		const keyFile = await writeKeyFile(server.url.origin, "openclaw", secret, { env });
		await new ConnectorRegistry({ env }).set("openclaw", { url: server.url.origin, keyFile, agentId: "alice" });
		const files = new OpenClawConnector().installHookFiles(process.env.SIGNET_PATH);
		const path = files.find((file) => file.endsWith("handler.js"));
		if (!path) throw new Error("No installed legacy hook");
		const installed: {
			default: (event: {
				type: string;
				action: string;
				context: { args: string };
				messages: string[];
			}) => Promise<void>;
		} = await import(path);
		const event = { type: "command", action: "recall", context: { args: "fixture question" }, messages: [] };
		await installed.default(event);
		expect(event.messages).toEqual(["fixture recall"]);
		expect(readFileSync(path, "utf8")).not.toContain(secret);
	} finally {
		server.stop(true);
	}
});

it("reinstall removes legacy inline credentials from config and its managed backup", async () => {
	const configPath = join(tmpRoot, "openclaw.json");
	const secret = `sig_sk_${crypto.randomUUID()}`;
	process.env.OPENCLAW_CONFIG_PATH = configPath;
	writeFileSync(
		configPath,
		JSON.stringify({
			plugins: { entries: { "signet-memory-openclaw": { enabled: true, config: { apiKey: secret, token: secret } } } },
		}),
	);
	const workspace = join(tmpRoot, "agents");
	const connector = new OpenClawConnector();
	const result = await connector.install(workspace, {
		configureWorkspace: false,
		runtimePath: "legacy",
	});
	expect(result.success).toBe(true);
	expect(readFileSync(configPath, "utf8")).not.toContain(secret);
	const backups = join(configDirectory(), "connector-installs", connector.installId(), "backups");
	for (const name of readdirSync(backups)) expect(readFileSync(join(backups, name), "utf8")).not.toContain(secret);
});

describe("OpenClawConnector config patching", () => {
	it("writes a recall hook that preserves recall metadata and supporting context", () => {
		const connector = new OpenClawConnector();
		const hookBasePath = join(tmpRoot, "agents");

		const written = connector.installHookFiles(hookBasePath);
		const handlerPath = written.find((path) => path.endsWith("hooks/agent-memory/handler.js"));

		if (!handlerPath) {
			throw new Error("Expected installHookFiles() to write hooks/agent-memory/handler.js");
		}
		const handlerJs = readFileSync(handlerPath, "utf-8");
		expect(handlerJs).toContain("async function recallMessage(data)");
		expect(handlerJs).toContain('if (typeof data?.message === "string") return data.message;');
		expect(handlerJs).toContain('await import("@signet/core")');
		expect(handlerJs).toContain('return "No matching memories found.";');
		expect(handlerJs).toContain("Keep a compact compatibility path");
		expect(handlerJs).toContain("rows.slice(0, 8)");
		expect(handlerJs).not.toContain("JSON.stringify(data, null, 2)");
		expect(handlerJs).toContain("event.messages.push(await recallMessage(data));");
		expect(handlerJs).not.toContain("Supporting context:");
		expect(handlerJs).not.toContain('data.results.map(r => `- ${r.content}`).join("\\\\n")');
	});

	it("does not patch workspace when configureWorkspace is false", async () => {
		const configPath = join(tmpRoot, "openclaw.json");
		const hookBasePath = join(tmpRoot, "agents");
		const workspacePath = "/home/test-user/.agents";

		writeFileSync(
			configPath,
			JSON.stringify(
				{
					agents: { defaults: { workspace: "/home/other/.agents" } },
					hooks: { internal: { entries: {} } },
				},
				null,
				2,
			),
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		await connector.install(hookBasePath, { configureWorkspace: false });

		const patched = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(patched.agents.defaults.workspace).toBe("/home/other/.agents");
		expect(patched.hooks.internal.entries["signet-memory"].enabled).toBe(false);
		expect(patched.plugins.entries["signet-memory-openclaw"].enabled).toBe(true);
		expect(patched.plugins.entries["signet-memory-openclaw"].hooks.allowConversationAccess).toBe(true);

		await connector.configureWorkspace(workspacePath);
		const workspacePatched = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(workspacePatched.agents.defaults.workspace).toBe(workspacePath);
	});

	it("patches JSON5 config files with comments and trailing commas", async () => {
		const configPath = join(tmpRoot, "openclaw.json5");
		const hookBasePath = join(tmpRoot, "agents");

		writeFileSync(
			configPath,
			`{
  // OpenClaw config
  agents: {
    defaults: {
      workspace: "/home/old/.agents",
    },
  },
  hooks: {
    internal: {
      entries: {},
    },
  },
}
`,
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		const result = await connector.install(hookBasePath, {
			configureWorkspace: false,
			configureHooks: true,
		});

		expect(result.configsPatched).toContain(configPath);

		const patched = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(patched.agents.defaults.workspace).toBe("/home/old/.agents");
		expect(patched.hooks.internal.entries["signet-memory"].enabled).toBe(false);
		expect(patched.plugins.entries["signet-memory-openclaw"].enabled).toBe(true);
		expect(patched.plugins.entries["signet-memory-openclaw"].hooks.allowConversationAccess).toBe(true);
	});

	it("grants required conversation access while preserving existing hook policy", async () => {
		const configPath = join(tmpRoot, "openclaw.json");
		const hookBasePath = join(tmpRoot, "agents");

		writeFileSync(
			configPath,
			JSON.stringify(
				{
					plugins: {
						entries: {
							"signet-memory-openclaw": {
								enabled: true,
								hooks: {
									allowPromptInjection: false,
									allowConversationAccess: false,
									timeoutMs: 45_000,
									timeouts: { before_prompt_build: 12_000 },
								},
								config: {
									daemonUrl: "http://localhost:9999",
									customSetting: "preserved",
								},
							},
						},
					},
				},
				null,
				2,
			),
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		await new OpenClawConnector().install(hookBasePath, {
			configureWorkspace: false,
			configureHooks: false,
			runtimePath: "plugin",
		});

		const patched = JSON.parse(readFileSync(configPath, "utf-8"));
		const entry = patched.plugins.entries["signet-memory-openclaw"];
		expect(entry.hooks).toEqual({
			allowPromptInjection: false,
			allowConversationAccess: true,
			timeoutMs: 45_000,
			timeouts: { before_prompt_build: 12_000 },
		});
		expect(entry.config).toEqual({
			daemonUrl: resolveSignetDaemonUrl(),
			customSetting: "preserved",
		});
	});

	it("does not execute non-JSON expressions while parsing configs", async () => {
		const configPath = join(tmpRoot, "openclaw.json");
		const hookBasePath = join(tmpRoot, "agents");
		writeFileSync(
			configPath,
			`({ agents: { defaults: { workspace: "/home/old/.agents" } }, hooks: { internal: { entries: {} } } })`,
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		const result = await connector.install(hookBasePath, {
			configureWorkspace: false,
			configureHooks: true,
		});

		expect(result.configsPatched).not.toContain(configPath);
		expect(result.warnings?.some((w) => w.includes("Invalid OpenClaw config at offset"))).toBe(true);
		expect(connector.getDiscoveredWorkspacePaths()).toHaveLength(0);
	});

	it("rejects temp directory as workspace", async () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					agents: { defaults: { workspace: "/home/user/.agents" } },
					hooks: { internal: { entries: {} } },
				},
				null,
				2,
			),
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		expect(connector.configureWorkspace(tmpRoot)).rejects.toThrow(/temp directory/);
		expect(connector.install(tmpRoot, { configureWorkspace: true })).rejects.toThrow(/temp directory/);
	});

	it("discovers workspace paths from config files", () => {
		const configPath = join(tmpRoot, "openclaw.json");
		const configPath2 = join(tmpRoot, "openclaw-2.json");
		const workspacePath = join(tmpRoot, "clawd");

		writeFileSync(
			configPath,
			JSON.stringify(
				{
					agents: { defaults: { workspace: workspacePath } },
				},
				null,
				2,
			),
		);
		writeFileSync(
			configPath2,
			JSON.stringify(
				{
					agents: { defaults: { workspace: workspacePath } },
				},
				null,
				2,
			),
		);

		process.env.OPENCLAW_CONFIG_PATH = `${configPath}:${configPath2}`;

		const connector = new OpenClawConnector();
		const workspaces = connector.getDiscoveredWorkspacePaths();
		expect(workspaces).toContain(workspacePath);
		expect(workspaces.filter((path) => path === workspacePath)).toHaveLength(1);
	});

	it("discovers config from OPENCLAW_STATE_DIR", () => {
		const stateDir = join(tmpRoot, "state-openclaw");
		const configPath = join(stateDir, "openclaw.json");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));

		process.env.OPENCLAW_STATE_DIR = stateDir;

		const connector = new OpenClawConnector();
		expect(connector.getDiscoveredConfigPaths()).toContain(configPath);
	});

	it("discovers config from CLAWDBOT_STATE_DIR", () => {
		const stateDir = join(tmpRoot, "state-clawdbot");
		const configPath = join(stateDir, "clawdbot.json");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));

		process.env.CLAWDBOT_STATE_DIR = stateDir;

		const connector = new OpenClawConnector();
		expect(connector.getDiscoveredConfigPaths()).toContain(configPath);
	});

	it("discovers moldbot and moltbot legacy default directories", () => {
		const moldbotPath = join(tmpRoot, ".moldbot", "moldbot.json");
		const moltbotPath = join(tmpRoot, ".moltbot", "moltbot.json");
		mkdirSync(join(tmpRoot, ".moldbot"), { recursive: true });
		mkdirSync(join(tmpRoot, ".moltbot"), { recursive: true });
		writeFileSync(moldbotPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));
		writeFileSync(moltbotPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));

		const connector = new OpenClawConnector();
		const discovered = connector.getDiscoveredConfigPaths();
		expect(discovered).toContain(moldbotPath);
		expect(discovered).toContain(moltbotPath);
	});

	it("does not cross-match filenames in legacy default directories", () => {
		const canonicalPath = join(tmpRoot, ".openclaw", "openclaw.json");
		const mismatchedPath = join(tmpRoot, ".openclaw", "clawdbot.json");
		mkdirSync(join(tmpRoot, ".openclaw"), { recursive: true });
		writeFileSync(canonicalPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));
		writeFileSync(mismatchedPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));

		const connector = new OpenClawConnector();
		const discovered = connector.getDiscoveredConfigPaths();
		expect(discovered).toContain(canonicalPath);
		expect(discovered).not.toContain(mismatchedPath);
	});

	it("keeps legacy OPENCLAW_STATE_HOME compatibility", () => {
		const stateHome = join(tmpRoot, "legacy-state-home");
		const configPath = join(stateHome, "openclaw.json");
		const legacyClawdbotPath = join(stateHome, "clawdbot.json");
		mkdirSync(stateHome, { recursive: true });
		writeFileSync(configPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));
		writeFileSync(legacyClawdbotPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));

		process.env.OPENCLAW_STATE_HOME = stateHome;

		const connector = new OpenClawConnector();
		const discovered = connector.getDiscoveredConfigPaths();
		expect(discovered).toContain(configPath);
		expect(discovered).not.toContain(legacyClawdbotPath);
	});

	it("discovers legacy-named config files under OPENCLAW_STATE_DIR", () => {
		const stateDir = join(tmpRoot, "state-openclaw-mixed");
		const legacyConfigPath = join(stateDir, "clawdbot.json");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(legacyConfigPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));

		process.env.OPENCLAW_STATE_DIR = stateDir;

		const connector = new OpenClawConnector();
		expect(connector.getDiscoveredConfigPaths()).toContain(legacyConfigPath);
	});

	it("does not cross-match filenames in XDG fallback directories", () => {
		const xdgConfigHome = join(tmpRoot, "xdg-config");
		process.env.XDG_CONFIG_HOME = xdgConfigHome;

		const canonicalPath = join(xdgConfigHome, "openclaw", "openclaw.json");
		const mismatchedPath = join(xdgConfigHome, "openclaw", "clawdbot.json");
		mkdirSync(join(xdgConfigHome, "openclaw"), { recursive: true });
		writeFileSync(canonicalPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));
		writeFileSync(mismatchedPath, JSON.stringify({ agents: { defaults: {} } }, null, 2));

		const connector = new OpenClawConnector();
		const discovered = connector.getDiscoveredConfigPaths();
		expect(discovered).toContain(canonicalPath);
		expect(discovered).not.toContain(mismatchedPath);
	});

	it("ignores invalid configs when discovering workspaces", () => {
		const goodConfigPath = join(tmpRoot, "openclaw.json");
		const badConfigPath = join(tmpRoot, "broken.json");

		writeFileSync(
			goodConfigPath,
			JSON.stringify(
				{
					agents: { defaults: { workspace: "/home/test-user/workspace" } },
				},
				null,
				2,
			),
		);
		writeFileSync(badConfigPath, "{ not valid json");

		process.env.OPENCLAW_CONFIG_PATH = `${goodConfigPath}:${badConfigPath}`;

		const connector = new OpenClawConnector();
		expect(connector.getDiscoveredWorkspacePaths()).toContain("/home/test-user/workspace");
	});

	it("detects plugin runtime path from config", () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					plugins: {
						slots: { memory: "signet-memory-openclaw" },
						entries: {
							"signet-memory-openclaw": {
								enabled: true,
							},
						},
					},
				},
				null,
				2,
			),
		);

		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		expect(connector.getRuntimeState()).toBe("plugin");
		expect(connector.getConfiguredRuntimePath()).toBe("plugin");
	});

	it("detects plugin runtime state from memory slot without plugin entry", () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					plugins: {
						slots: { memory: "signet-memory-openclaw" },
						entries: {},
					},
				},
				null,
				2,
			),
		);

		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		expect(connector.getRuntimeState()).toBe("plugin");
		expect(connector.getConfiguredRuntimePath()).toBe("plugin");
	});

	it("detects legacy runtime path from config", () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					hooks: {
						internal: {
							entries: {
								"signet-memory": {
									enabled: true,
								},
							},
						},
					},
				},
				null,
				2,
			),
		);

		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		expect(connector.getConfiguredRuntimePath()).toBe("legacy");
	});

	it("detects dual runtime state from config", () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					hooks: {
						internal: {
							entries: {
								"signet-memory": {
									enabled: true,
								},
							},
						},
					},
					plugins: {
						slots: { memory: "signet-memory-openclaw" },
						entries: {
							"signet-memory-openclaw": {
								enabled: true,
							},
						},
					},
				},
				null,
				2,
			),
		);

		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		expect(connector.getRuntimeState()).toBe("dual");
		expect(connector.getConfiguredRuntimePath()).toBe("plugin");
	});

	it("detects dual runtime state across multiple discovered configs", () => {
		const openClawConfigPath = join(tmpRoot, "openclaw.json");
		const clawdbotConfigPath = join(tmpRoot, "clawdbot.json");
		writeFileSync(
			openClawConfigPath,
			JSON.stringify(
				{
					plugins: {
						slots: { memory: "signet-memory-openclaw" },
						entries: {
							"signet-memory-openclaw": {
								enabled: true,
							},
						},
					},
				},
				null,
				2,
			),
		);
		writeFileSync(
			clawdbotConfigPath,
			JSON.stringify(
				{
					hooks: {
						internal: {
							entries: {
								"signet-memory": {
									enabled: true,
								},
							},
						},
					},
				},
				null,
				2,
			),
		);

		process.env.OPENCLAW_CONFIG_PATH = openClawConfigPath;
		process.env.CLAWDBOT_CONFIG_PATH = clawdbotConfigPath;

		const connector = new OpenClawConnector();
		expect(connector.getRuntimeState()).toBe("dual");
		expect(connector.getConfiguredRuntimePath()).toBe("plugin");
	});

	it("adds signet memory plugin to plugins.allow during plugin install", async () => {
		const configPath = join(tmpRoot, "openclaw.json");
		const basePath = join(tmpRoot, "agents");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					plugins: {
						allow: ["existing-plugin"],
						entries: {},
					},
				},
				null,
				2,
			),
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		await connector.install(basePath, {
			configureWorkspace: false,
			configureHooks: false,
			runtimePath: "plugin",
		});

		const patched = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(patched.plugins.allow).toContain("existing-plugin");
		expect(patched.plugins.allow).toContain("signet-memory-openclaw");
	});

	it("patchLoadPaths adds signet memory plugin to plugins.allow", () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					plugins: {
						load: {
							paths: ["/tmp/a"],
						},
						entries: {},
					},
				},
				null,
				2,
			),
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		const result = connector.patchLoadPaths("/tmp/b");
		expect(result.patched).toContain(configPath);

		const patched = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(patched.plugins.load.paths).toEqual(["/tmp/a", "/tmp/b"]);
		expect(patched.plugins.allow).toContain("signet-memory-openclaw");
	});

	it("patchLoadPaths patches allowlist when search path already exists", () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					plugins: {
						load: {
							paths: ["/tmp/a"],
						},
						entries: {},
					},
				},
				null,
				2,
			),
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		const result = connector.patchLoadPaths("/tmp/a");
		expect(result.patched).toContain(configPath);

		const patched = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(patched.plugins.load.paths).toEqual(["/tmp/a"]);
		expect(patched.plugins.allow).toContain("signet-memory-openclaw");
	});

	it("uninstall removes signet memory plugin from plugins.allow", async () => {
		const configPath = join(tmpRoot, "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					hooks: {
						internal: {
							entries: {
								"signet-memory": {
									enabled: true,
								},
							},
						},
					},
					plugins: {
						allow: ["existing-plugin", "signet-memory-openclaw"],
						slots: {
							memory: "signet-memory-openclaw",
						},
						entries: {
							"signet-memory-openclaw": {
								enabled: true,
							},
						},
					},
				},
				null,
				2,
			),
		);
		process.env.OPENCLAW_CONFIG_PATH = configPath;

		const connector = new OpenClawConnector();
		await connector.uninstall(join(tmpRoot, "agents"));

		const patched = JSON.parse(readFileSync(configPath, "utf-8"));
		expect(patched.plugins.allow).toContain("existing-plugin");
		expect(patched.plugins.allow).not.toContain("signet-memory-openclaw");
		expect(patched.plugins.entries["signet-memory-openclaw"].enabled).toBe(false);
		expect(patched.plugins.slots.memory).toBe("memory-core");
	});
});

describe("OpenClawConnector.install — legacy SIGNET block migration", () => {
	it("strips legacy block from AGENTS.md and reports path in filesWritten", async () => {
		const agentsPath = join(tmpRoot, "AGENTS.md");
		writeFileSync(agentsPath, "before\n<!-- SIGNET:START -->\nmanaged block\n<!-- SIGNET:END -->\nafter\n", "utf-8");
		const result = await new OpenClawConnector().install(tmpRoot, {
			configureWorkspace: false,
			configureHooks: false,
		});
		expect(readFileSync(agentsPath, "utf-8")).toBe("before\nafter\n");
		expect(result.filesWritten).toContain(agentsPath);
	});

	it("leaves AGENTS.md untouched when no legacy block present", async () => {
		const agentsPath = join(tmpRoot, "AGENTS.md");
		writeFileSync(agentsPath, "plain content\n", "utf-8");
		const result = await new OpenClawConnector().install(tmpRoot, {
			configureWorkspace: false,
			configureHooks: false,
		});
		expect(readFileSync(agentsPath, "utf-8")).toBe("plain content\n");
		expect(result.filesWritten).not.toContain(agentsPath);
	});
});

describe("OpenClaw install ledger", () => {
	it("removes every hook file it wrote under the workspace it was given", async () => {
		const workspace = join(tmpRoot, "custom-workspace");
		mkdirSync(workspace, { recursive: true });
		const connector = new OpenClawConnector();
		const written = connector.installHookFiles(workspace);
		expect(written).toContain(join(workspace, "hooks", "agent-memory", "MIGRATION.md"));

		await connector.uninstall(workspace);

		expect(written.filter((path) => existsSync(path))).toEqual([]);
	});

	it("connect fails and leaves the config untouched when its backup cannot be saved", async () => {
		const configPath = join(tmpRoot, "openclaw.json");
		const original = `${JSON.stringify({ plugins: { entries: {} } })}\n`;
		writeFileSync(configPath, original);
		process.env.OPENCLAW_CONFIG_PATH = configPath;
		const connector = new OpenClawConnector({ configureWorkspace: false, runtimePath: "legacy" });
		const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
		const backup = `${hash(realpathSync(configPath)).slice(0, 16)}.${hash(original)}`;
		const backups = join(configDirectory(), "connector-installs", connector.installId(), "backups");
		mkdirSync(join(backups, backup), { recursive: true });

		await expect(connectHarness(connector, join(tmpRoot, "agents"))).rejects.toThrow(/could not save/);

		expect(readFileSync(configPath, "utf-8")).toBe(original);
	});
});

describe("OpenClaw plugin package step", () => {
	it("connect installs the plugin package and links it into OpenClaw", async () => {
		const workspace = join(tmpRoot, "workspace");
		const pkg = join(tmpRoot, "global", "@signetai", "signet-memory-openclaw");
		mkdirSync(join(pkg, "dist"), { recursive: true });
		writeFileSync(join(pkg, "dist", "index.js"), "export default {};\n");
		mkdirSync(workspace, { recursive: true });
		const configPath = join(tmpRoot, ".openclaw", "openclaw.json");
		mkdirSync(join(tmpRoot, ".openclaw"), { recursive: true });
		writeFileSync(configPath, "{}\n");
		process.env.OPENCLAW_CONFIG_PATH = configPath;
		const requested: string[] = [];
		const connector = new OpenClawConnector({
			version: "9.9.9",
			configureWorkspace: false,
			pluginPackage: async (_basePath, version) => {
				requested.push(version);
				return pkg;
			},
		});

		await connectHarness(connector, workspace);

		expect(requested).toEqual(["9.9.9"]);
		expect(readlinkSync(join(tmpRoot, ".openclaw", "extensions", "signet-memory-openclaw"))).toBe(pkg);
		expect(JSON.parse(readFileSync(configPath, "utf-8")).plugins.load.paths).toContain(join(pkg, ".."));
	});

	it("connect fails and removes what it wrote when the plugin package cannot be installed", async () => {
		const workspace = join(tmpRoot, "workspace");
		mkdirSync(workspace, { recursive: true });
		const configPath = join(tmpRoot, ".openclaw", "openclaw.json");
		mkdirSync(join(tmpRoot, ".openclaw"), { recursive: true });
		writeFileSync(configPath, "{}\n");
		process.env.OPENCLAW_CONFIG_PATH = configPath;
		const connector = new OpenClawConnector({
			version: "9.9.9",
			configureWorkspace: false,
			pluginPackage: async () => undefined,
		});

		await expect(connectHarness(connector, workspace)).rejects.toThrow(/plugin-package/);

		expect(readFileSync(configPath, "utf-8")).toBe("{}\n");
		expect(existsSync(join(workspace, "hooks", "agent-memory", "handler.js"))).toBe(false);
	});
});

describe("OpenClaw standalone installer", () => {
	it.skipIf(process.platform === "win32")("asks for its own version and undoes a failed install", () => {
		const workspace = join(tmpRoot, "agents");
		const config = join(tmpRoot, ".openclaw", "openclaw.json");
		const bin = join(tmpRoot, "bin");
		const log = join(tmpRoot, "requested");
		const temporary = join(tmpRoot, "tmp");
		for (const dir of [workspace, join(config, ".."), bin, temporary]) mkdirSync(dir, { recursive: true });
		writeFileSync(config, "{}\n");
		for (const name of ["npm", "bun", "pnpm", "yarn"])
			writeFileSync(join(bin, name), `#!/bin/sh\necho "$*" >> '${log}'\nexit 1\n`, { mode: 0o755 });
		const packageDir = join(import.meta.dir, "..");
		const result = Bun.spawnSync(
			[process.execPath, join(packageDir, "bin", "install.js"), "install", "--path", workspace],
			{ env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmpRoot, TMPDIR: temporary } },
		);
		const { version } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8"));
		expect(readFileSync(log, "utf-8")).toContain(`@signetai/signet-memory-openclaw@${version}`);
		expect(result.exitCode).toBe(1);
		expect(readFileSync(config, "utf-8")).toBe("{}\n");
	});
});

describe("OpenClaw user hook files", () => {
	it("restores a user's own hook file on disconnect", async () => {
		const workspace = join(tmpRoot, "agents");
		const handler = join(workspace, "hooks", "agent-memory", "handler.js");
		mkdirSync(join(handler, ".."), { recursive: true });
		writeFileSync(handler, "export default async () => 'mine';\n");
		process.env.OPENCLAW_CONFIG_PATH = join(tmpRoot, "openclaw.json");
		writeFileSync(process.env.OPENCLAW_CONFIG_PATH, "{}\n");
		const connector = new OpenClawConnector();
		await connector.install(workspace, { configureWorkspace: false, runtimePath: "legacy" });
		await connector.uninstall(workspace);
		expect(readFileSync(handler, "utf-8")).toBe("export default async () => 'mine';\n");
	});
});
