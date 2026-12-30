import "../../../tests/support/connector-safety.js";
import { ConnectorRegistry } from "../../../libs/sdk/src/node";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { configDirectory } from "@signet/core/private-state";
import { HermesAgentConnector, diagnoseHermesIntegration } from "./src/index.js";

const originalEnv = {
	HOME: process.env.HOME,
	PATH: process.env.PATH,
	PYTHON: process.env.PYTHON,
	HERMES_REPO: process.env.HERMES_REPO,
	HERMES_HOME: process.env.HERMES_HOME,
	SIGNET_AGENT_ID: process.env.SIGNET_AGENT_ID,
	SIGNET_AGENT_WORKSPACE: process.env.SIGNET_AGENT_WORKSPACE,
	SIGNET_DAEMON_URL: process.env.SIGNET_DAEMON_URL,
	SIGNET_TRUSTED_DAEMON_ORIGINS: process.env.SIGNET_TRUSTED_DAEMON_ORIGINS,
	SIGNET_API_KEY: process.env.SIGNET_API_KEY,
	SIGNET_TOKEN: process.env.SIGNET_TOKEN,
	SIGNET_AGENT_READ_POLICY: process.env.SIGNET_AGENT_READ_POLICY,
	SIGNET_AGENT_MEMORY_POLICY: process.env.SIGNET_AGENT_MEMORY_POLICY,
	SIGNET_AGENT_POLICY_GROUP: process.env.SIGNET_AGENT_POLICY_GROUP,
	SIGNET_SKIP_AGENT_REGISTER: process.env.SIGNET_SKIP_AGENT_REGISTER,
	SIGNET_DIR: process.env.SIGNET_DIR,
	SIGNET_CONNECTOR_ASSETS_DIR: process.env.SIGNET_CONNECTOR_ASSETS_DIR,
};

function resolveTestPythonPath(): string {
	const candidates =
		process.platform === "win32"
			? [
					{ command: "py", args: ["-3"] },
					{ command: "python", args: [] },
					{ command: "python3", args: [] },
				]
			: [
					{ command: "python3", args: [] },
					{ command: "python", args: [] },
				];
	for (const candidate of candidates) {
		const result = spawnSync(candidate.command, [...candidate.args, "-c", "import sys; print(sys.executable)"], {
			encoding: "utf-8",
		});
		const executable = result.stdout.trim();
		if (result.status === 0 && executable) return executable;
	}
	throw new Error("A Python 3 interpreter is required for the Hermes connector tests");
}

function writeTestPythonLauncher(source: string, destination: string): void {
	if (process.platform === "win32") {
		writeFileSync(`${destination}.cmd`, `@echo off\r\n"${source}" %*\r\n`);
		return;
	}

	const escapedSource = source.replaceAll("'", "'\\''");
	writeFileSync(destination, `#!/bin/sh\nexec '${escapedSource}' "$@"\n`);
	chmodSync(destination, 0o755);
}

let tmpRoot = "";

function restoreEnv(name: keyof typeof originalEnv): void {
	const value = originalEnv[name];
	if (typeof value === "string") {
		process.env[name] = value;
		return;
	}
	delete process.env[name];
}

function writeHermesMemoryFixture(hermesRepo: string): void {
	mkdirSync(join(hermesRepo, "agent"), { recursive: true });
	mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
	writeFileSync(join(hermesRepo, "agent", "__init__.py"), "");
	writeFileSync(
		join(hermesRepo, "agent", "memory_provider.py"),
		[
			"class MemoryProvider:",
			"    @property",
			"    def name(self):",
			"        return self.__class__.__name__",
			"    def get_tool_schemas(self):",
			"        return []",
			"",
		].join("\n"),
	);
	writeFileSync(
		join(hermesRepo, "agent", "memory_manager.py"),
		[
			"class MemoryManager:",
			"    def __init__(self):",
			"        self.providers = []",
			"    def add_provider(self, provider):",
			"        self.providers.append(provider)",
			"    def get_all_tool_names(self):",
			"        names = []",
			"        for provider in self.providers:",
			"            for schema in provider.get_tool_schemas():",
			"                name = schema.get('name')",
			"                if name:",
			"                    names.append(name)",
			"        return names",
			"",
		].join("\n"),
	);
	writeFileSync(
		join(hermesRepo, "hermes_constants.py"),
		[
			"import os",
			"from pathlib import Path",
			"def get_hermes_home():",
			"    return Path(os.environ.get('HERMES_HOME', str(Path.home() / '.hermes')))",
			"",
		].join("\n"),
	);
	writeFileSync(join(hermesRepo, "plugins", "__init__.py"), "");
	writeFileSync(
		join(hermesRepo, "plugins", "memory", "__init__.py"),
		[
			"import importlib.util",
			"import os",
			"import sys",
			"from pathlib import Path",
			"",
			"_MEMORY_PLUGINS_DIR = Path(__file__).parent",
			"",
			"def _get_user_plugins_dir():",
			"    user_dir = Path(os.environ['HERMES_HOME']) / 'plugins'",
			"    return user_dir if user_dir.is_dir() else None",
			"",
			"def _is_memory_provider_dir(path):",
			"    init_file = path / '__init__.py'",
			"    if not init_file.exists():",
			"        return False",
			"    source = init_file.read_text(errors='replace')[:8192]",
			"    return 'register_memory_provider' in source or 'MemoryProvider' in source",
			"",
			"def find_provider_dir(name):",
			"    bundled = _MEMORY_PLUGINS_DIR / name",
			"    if (bundled / '__init__.py').exists():",
			"        return bundled",
			"    user_dir = _get_user_plugins_dir()",
			"    if user_dir:",
			"        candidate = user_dir / name",
			"        if candidate.is_dir() and _is_memory_provider_dir(candidate):",
			"            return candidate",
			"    return None",
			"",
			"def discover_memory_providers():",
			"    found = []",
			"    user_dir = _get_user_plugins_dir()",
			"    if user_dir:",
			"        for child in sorted(user_dir.iterdir()):",
			"            if child.is_dir() and _is_memory_provider_dir(child):",
			"                found.append((child.name, '', True))",
			"    return found",
			"",
			"class _Context:",
			"    def __init__(self):",
			"        self.provider = None",
			"    def register_memory_provider(self, provider):",
			"        self.provider = provider",
			"",
			"def load_memory_provider(name):",
			"    provider_dir = find_provider_dir(name)",
			"    if not provider_dir:",
			"        return None",
			"    module_name = f'plugins.memory.{name}'",
			"    spec = importlib.util.spec_from_file_location(",
			"        module_name,",
			"        str(provider_dir / '__init__.py'),",
			"        submodule_search_locations=[str(provider_dir)],",
			"    )",
			"    module = importlib.util.module_from_spec(spec)",
			"    sys.modules[module_name] = module",
			"    __import__('sys').path.insert(0, str(__import__('pathlib').Path(spec.origin).parent)); spec.loader.exec_module(module)",
			"    ctx = _Context()",
			"    module.register(ctx)",
			"    return ctx.provider",
			"",
		].join("\n"),
	);
}

let daemonFixture: ReturnType<typeof Bun.serve>;
const authFetch = globalThis.fetch;
let auth: ReturnType<typeof spyOn>;
beforeEach(() => {
	auth = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			(input: string | URL | Request, init?: RequestInit): Promise<Response> =>
				String(input).endsWith("/api/mode")
					? Promise.resolve(Response.json({ requiresAuth: true }))
					: authFetch(input, init),
			{ preconnect: authFetch.preconnect },
		),
	);
});
afterEach(() => {
	auth.mockRestore();
});

beforeEach(async () => {
	tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "signet-hermes-connector-")));
	process.env.HOME = tmpRoot;
	delete process.env.PYTHON;
	delete process.env.HERMES_REPO;
	delete process.env.HERMES_HOME;
	delete process.env.SIGNET_AGENT_ID;
	delete process.env.SIGNET_AGENT_WORKSPACE;
	daemonFixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/health") return Response.json({ status: "ok" });
			if (path === "/api/status") return Response.json({ agentId: "default" });
			return Response.json({ reason: "not_found" }, { status: 404 });
		},
	});
	process.env.SIGNET_DAEMON_URL = daemonFixture.url.origin;
	await new ConnectorRegistry({ env: { HOME: tmpRoot } }).set("hermes-agent", {
		url: daemonFixture.url.origin,
		agentId: "default",
	});
	delete process.env.SIGNET_TRUSTED_DAEMON_ORIGINS;
	delete process.env.SIGNET_TOKEN;
	delete process.env.SIGNET_API_KEY;
	delete process.env.SIGNET_AGENT_READ_POLICY;
	delete process.env.SIGNET_AGENT_MEMORY_POLICY;
	delete process.env.SIGNET_AGENT_POLICY_GROUP;
	process.env.SIGNET_SKIP_AGENT_REGISTER = "1";
	delete process.env.SIGNET_DIR;
	delete process.env.SIGNET_CONNECTOR_ASSETS_DIR;
});

afterEach(() => {
	daemonFixture.stop(true);
	restoreEnv("HOME");
	restoreEnv("PATH");
	restoreEnv("PYTHON");
	restoreEnv("HERMES_REPO");
	restoreEnv("HERMES_HOME");
	restoreEnv("SIGNET_AGENT_ID");
	restoreEnv("SIGNET_AGENT_WORKSPACE");
	restoreEnv("SIGNET_DAEMON_URL");
	restoreEnv("SIGNET_TRUSTED_DAEMON_ORIGINS");
	restoreEnv("SIGNET_TOKEN");
	restoreEnv("SIGNET_API_KEY");
	restoreEnv("SIGNET_AGENT_READ_POLICY");
	restoreEnv("SIGNET_AGENT_MEMORY_POLICY");
	restoreEnv("SIGNET_AGENT_POLICY_GROUP");
	restoreEnv("SIGNET_SKIP_AGENT_REGISTER");
	restoreEnv("SIGNET_DIR");
	restoreEnv("SIGNET_CONNECTOR_ASSETS_DIR");
	if (tmpRoot) {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

function forgetLedger(): void {
	rmSync(join(configDirectory(), "connector-installs"), { recursive: true });
}

describe("HermesAgentConnector.isInstalled()", () => {
	it("returns false when plugin __init__.py is absent", () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_REPO = hermesRepo;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");

		expect(new HermesAgentConnector().isInstalled()).toBe(false);
	});

	it("returns false when the plugin exists but Hermes is not configured to use signet", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		process.env.HERMES_REPO = hermesRepo;
		await new HermesAgentConnector().install(tmpRoot);
		writeFileSync(join(process.env.HERMES_HOME, "config.yaml"), "memory:\n  provider: honcho\n");

		expect(new HermesAgentConnector().isInstalled()).toBe(false);
	});

	it("returns true when a fixed Signet provider is installed and activated", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		process.env.HERMES_REPO = hermesRepo;

		await new HermesAgentConnector().install(tmpRoot);

		expect(new HermesAgentConnector().isInstalled()).toBe(true);
	});

	it("returns true when Hermes uses dotted memory.provider config", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory.provider: signet\n");
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		await new HermesAgentConnector().install(tmpRoot);

		expect(new HermesAgentConnector().isInstalled()).toBe(true);
	});

	it("returns false when dotted memory.provider conflicts with nested Signet provider", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		await new HermesAgentConnector().install(tmpRoot);
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  provider: signet\nmemory.provider: honcho\n");

		expect(new HermesAgentConnector().isInstalled()).toBe(false);
	});

	it("ignores nested provider keys when checking Hermes memory provider config", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		await new HermesAgentConnector().install(tmpRoot);
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  some_feature:\n    provider: signet\n");

		expect(new HermesAgentConnector().isInstalled()).toBe(false);
	});

	it("counts a stale repo plugin as installed so an update refreshes it", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		await new HermesAgentConnector().install(tmpRoot);
		writeFileSync(
			join(hermesRepo, "plugins", "memory", "signet", "signet.install.json"),
			JSON.stringify({
				connector: "@signet/connector-hermes-agent",
				schemaVersion: 1,
				connectorVersion: "0.0.0",
				sourceHash: "stale",
				targetKind: "repo",
				installedAt: "2026-01-01T00:00:00.000Z",
			}),
		);

		expect(new HermesAgentConnector().isInstalled()).toBe(true);
	});
});

describe("HermesAgentConnector.install()", () => {
	it("copies plugin files into both user and repo plugin locations when HERMES_REPO is set", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_REPO = hermesRepo;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");

		const connector = new HermesAgentConnector();
		const result = await connector.install(tmpRoot);

		const repoPluginDir = join(hermesRepo, "plugins", "memory", "signet");
		const userPluginDir = join(process.env.HERMES_HOME, "plugins", "signet");
		expect(result.success).toBe(true);
		expect(existsSync(join(repoPluginDir, "__init__.py"))).toBe(true);
		expect(existsSync(join(repoPluginDir, "client.py"))).toBe(true);
		expect(existsSync(join(repoPluginDir, "plugin.yaml"))).toBe(true);
		expect(existsSync(join(repoPluginDir, "signet.install.json"))).toBe(true);
		expect(readFileSync(join(repoPluginDir, "__init__.py"), "utf-8")).toContain(
			"Ask a natural-language question with entity, event, and timeframe when possible",
		);
		expect(readFileSync(join(repoPluginDir, "__init__.py"), "utf-8")).toContain("Avoid bag-of-keywords queries");
		expect(existsSync(join(userPluginDir, "__init__.py"))).toBe(true);
		expect(existsSync(join(userPluginDir, "client.py"))).toBe(true);
		expect(existsSync(join(userPluginDir, "plugin.yaml"))).toBe(true);
		expect(existsSync(join(userPluginDir, "signet.install.json"))).toBe(true);
		const lifecycle = readFileSync(join(import.meta.dir, "hermes-plugin", "hook-lifecycle.json"), "utf8");
		for (const directory of [userPluginDir, repoPluginDir]) {
			const asset = join(directory, "hook-lifecycle.json");
			expect(result.filesWritten).toContain(asset);
			expect(readFileSync(asset, "utf8")).toBe(lifecycle);
		}
		expect(connector.isInstalled()).toBe(true);
	});

	it("copies plugin files into $HERMES_HOME/plugins/signet when HERMES_REPO is unset", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		const result = await connector.install(tmpRoot);

		const pluginDir = join(hermesHome, "plugins", "signet");
		expect(result.success).toBe(true);
		expect(result.warnings.some((w) => w.includes("Hermes Agent install not found"))).toBe(false);
		expect(existsSync(join(pluginDir, "__init__.py"))).toBe(true);
		expect(existsSync(join(pluginDir, "client.py"))).toBe(true);
		expect(existsSync(join(pluginDir, "signet.install.json"))).toBe(true);
		expect(connector.isInstalled()).toBe(true);
	});

	it("copies plugin files into HERMES_HOME when HERMES_REPO is unset", async () => {
		const hermesHome = join(tmpRoot, "custom-hermes-home");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		const result = await connector.install(tmpRoot);

		const pluginDir = join(hermesHome, "plugins", "signet");
		expect(result.success).toBe(true);
		expect(result.warnings.some((w) => w.includes("Hermes Agent install not found"))).toBe(false);
		expect(existsSync(join(pluginDir, "__init__.py"))).toBe(true);
		expect(existsSync(join(pluginDir, "signet.install.json"))).toBe(true);
		expect(connector.isInstalled()).toBe(true);
	});

	it("rejects a symlinked ambient Hermes plugin parent", async () => {
		const hermesHome = join(tmpRoot, "ambient-symlink-home");
		const victim = join(tmpRoot, "ambient-symlink-victim");
		mkdirSync(hermesHome, { recursive: true });
		mkdirSync(victim, { recursive: true });
		symlinkSync(victim, join(hermesHome, "plugins"));
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(false);
		expect(result.warnings?.some((warning) => /symlinked|escapes validated root/.test(warning))).toBe(true);
		expect(existsSync(join(victim, "signet"))).toBe(false);
	});

	it("rejects a symlinked Hermes repo plugin parent", async () => {
		const hermesHome = join(tmpRoot, "repo-symlink-home");
		const hermesRepo = join(tmpRoot, "repo-symlink-hermes");
		const victim = join(tmpRoot, "repo-symlink-victim");
		mkdirSync(join(hermesRepo, "plugins"), { recursive: true });
		mkdirSync(victim, { recursive: true });
		symlinkSync(victim, join(hermesRepo, "plugins", "memory"));
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(false);
		expect(result.warnings?.some((warning) => /symlinked|escapes validated root/.test(warning))).toBe(true);
		expect(existsSync(join(victim, "signet"))).toBe(false);
	});

	it("fails when the user plugin is the only usable target and cannot be written", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "plugins"), "not a directory");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(false);
		expect(result.message).toContain("could not install the Hermes user Signet provider");
		expect(result.warnings.some((w) => w.includes("Failed to install Hermes user plugin files"))).toBe(true);
		expect(result.configsPatched ?? []).not.toContain(join(hermesHome, "config.yaml"));
		expect(readFileSync(join(hermesHome, "plugins"), "utf-8")).toBe("not a directory");
	});

	it("succeeds when the user plugin copy fails but the repo plugin copy is refreshed", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(hermesHome, { recursive: true });
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		writeFileSync(join(hermesHome, "plugins"), "not a directory");
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(true);
		expect(result.warnings.some((w) => w.includes("Failed to install Hermes user plugin files"))).toBe(true);
		expect(existsSync(join(hermesRepo, "plugins", "memory", "signet", "signet.install.json"))).toBe(true);
		expect(new HermesAgentConnector().isInstalled()).toBe(true);
	});

	it("fails when a discoverable repo plugin copy cannot be refreshed", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(hermesHome, { recursive: true });
		mkdirSync(join(hermesRepo, "plugins"), { recursive: true });
		writeFileSync(join(hermesRepo, "plugins", "memory"), "not a directory");
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(false);
		expect(result.message).toContain("could not refresh the Hermes repo Signet provider");
		expect(result.warnings.some((w) => w.includes("Failed to refresh Hermes repo plugin files"))).toBe(true);
		expect(existsSync(join(hermesHome, "plugins", "signet", "signet.install.json"))).toBe(true);
		expect(result.configsPatched ?? []).not.toContain(join(hermesHome, "config.yaml"));
		expect(new HermesAgentConnector().isInstalled()).toBe(false);
	});

	it("counts a plugin with a stale marker as installed so an update refreshes it", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_HOME = hermesHome;

		await new HermesAgentConnector().install(tmpRoot);
		writeFileSync(
			join(hermesHome, "plugins", "signet", "signet.install.json"),
			JSON.stringify({
				connector: "@signet/connector-hermes-agent",
				schemaVersion: 1,
				connectorVersion: "0.0.0",
				sourceHash: "stale",
				targetKind: "user",
				installedAt: "2026-01-01T00:00:00.000Z",
			}),
		);

		expect(new HermesAgentConnector().isInstalled()).toBe(true);
	});

	it("reports Hermes diagnostic failures with repair hints", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_HOME = hermesHome;

		const report = await diagnoseHermesIntegration({
			hermesHome,
			hermesRepo: null,
			daemonUrl: "http://127.0.0.1:1",
		});

		expect(report.ok).toBe(false);
		expect(report.checks.map((check) => check.id)).toContain("tool-routing");
		expect(report.checks.every((check) => typeof check.detail === "string" && check.detail.length > 0)).toBe(true);
		expect(report.warnings.some((warning) => warning.includes("Hermes checkout was not found"))).toBe(true);
	});

	it("accepts a current user-plugin-only install in Hermes diagnostics", async () => {
		const originalFetch = globalThis.fetch;
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_HOME = hermesHome;

		globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;

		try {
			await new HermesAgentConnector().install(tmpRoot);

			const report = await diagnoseHermesIntegration({
				hermesHome,
				hermesRepo: null,
				daemonUrl: "http://127.0.0.1:3850",
			});
			const checks = Object.fromEntries(report.checks.map((check) => [check.id, check]));

			expect(report.ok).toBe(true);
			expect(checks["user-plugin"]?.ok).toBe(true);
			expect(checks["repo-plugin"]?.ok).toBe(true);
			expect(checks["tool-routing"]?.ok).toBe(true);
			expect(checks["repo-plugin"]?.detail).toContain("using user plugin copy only");
			expect(checks["tool-routing"]?.detail).toContain("runtime probe skipped without Hermes checkout");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("activates signet as Hermes memory provider in config.yaml", async () => {
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(true);
		expect(result.configsPatched).toContain(join(process.env.HERMES_HOME, "config.yaml"));
		expect(readFileSync(join(process.env.HERMES_HOME, "config.yaml"), "utf-8")).toContain(
			"memory:\n  provider: signet\n",
		);
	});

	it("preserves existing Hermes config when activating signet", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "model: test\nmemory:\n  nudge_interval: 10\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const config = readFileSync(join(hermesHome, "config.yaml"), "utf-8");

		expect(result.success).toBe(true);
		expect(config).toContain("model: test\n");
		expect(config).toContain("memory:\n  provider: signet\n  nudge_interval: 10\n");
	});

	it("preserves dotted memory.provider config when it is already signet", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "model: test\nmemory.provider: signet\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const config = readFileSync(join(hermesHome, "config.yaml"), "utf-8");

		expect(result.success).toBe(true);
		expect(result.configsPatched ?? []).not.toContain(join(hermesHome, "config.yaml"));
		expect(config).toBe("model: test\nmemory.provider: signet\n");
	});

	it("updates dotted memory.provider config without appending a nested memory block", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "model: test\nmemory.provider: honcho\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const config = readFileSync(join(hermesHome, "config.yaml"), "utf-8");

		expect(result.success).toBe(true);
		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(config).toContain("model: test\n");
		expect(config).toContain("memory.provider: signet\n");
		expect(config).not.toContain("memory:\n  provider: signet\n");
	});

	it("uses dotted memory.provider as the only active provider in mixed-form config", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(
			join(hermesHome, "config.yaml"),
			"model: test\nmemory:\n  nudge_interval: 10\nmemory.provider: honcho\n",
		);
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const config = readFileSync(join(hermesHome, "config.yaml"), "utf-8");

		expect(result.success).toBe(true);
		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(config).toBe("model: test\nmemory:\n  nudge_interval: 10\nmemory.provider: signet\n");
		expect(config).not.toContain("provider: signet\n  nudge_interval");
	});

	it("backs up the dotted provider when both provider forms need cleanup", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(
			join(hermesHome, "config.yaml"),
			"model: test\nmemory:\n  provider: stale\n  nudge_interval: 10\nmemory.provider: honcho\n",
		);
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const backup = JSON.parse(readFileSync(join(hermesHome, "signet.provider.backup.json"), "utf-8"));

		expect(result.success).toBe(true);
		expect(result.filesWritten).toContain(join(hermesHome, "signet.provider.backup.json"));
		expect(backup).toMatchObject({
			providerKind: "dotted",
			previousProvider: "honcho",
		});
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe(
			"model: test\nmemory:\n  nudge_interval: 10\nmemory.provider: signet\n",
		);
	});

	it("removes nested provider when dotted memory.provider is active", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(
			join(hermesHome, "config.yaml"),
			"model: test\nmemory:\n  provider: honcho\n  nudge_interval: 10\nmemory.provider: signet\n",
		);
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const config = readFileSync(join(hermesHome, "config.yaml"), "utf-8");
		const backup = JSON.parse(readFileSync(join(hermesHome, "signet.provider.backup.json"), "utf-8"));

		expect(result.success).toBe(true);
		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(result.filesWritten).toContain(join(hermesHome, "signet.provider.backup.json"));
		expect(backup).toMatchObject({
			providerKind: "nested",
			previousProvider: "honcho",
		});
		expect(config).toBe("model: test\nmemory:\n  nudge_interval: 10\nmemory.provider: signet\n");
	});

	it("adds direct memory provider without rewriting nested provider keys", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "model: test\nmemory:\n  some_feature:\n    provider: honcho\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const config = readFileSync(join(hermesHome, "config.yaml"), "utf-8");

		expect(result.success).toBe(true);
		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(config).toBe("model: test\nmemory:\n  provider: signet\n  some_feature:\n    provider: honcho\n");
	});

	it("records the previous nested memory provider before replacing it", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  provider: honcho\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const backupPath = join(hermesHome, "signet.provider.backup.json");
		const backup = JSON.parse(readFileSync(backupPath, "utf-8"));

		expect(result.filesWritten).toContain(backupPath);
		expect(backup).toMatchObject({
			schemaVersion: 1,
			configPath: join(hermesHome, "config.yaml"),
			providerKind: "nested",
			previousProvider: "honcho",
		});
	});

	it("warns instead of patching unsafe memory config YAML", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory: [\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(false);
		expect(result.message).toContain("not activated");
		expect(result.message).not.toContain("deployed and activated");
		expect(result.warnings.some((w) => w.includes("Could not safely patch Hermes memory.provider"))).toBe(true);
		expect(new HermesAgentConnector().isInstalled()).toBe(false);
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe("memory: [\n");
	});

	it("fails safely instead of patching non-mapping memory blocks", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "model: test\nmemory:\n  - honcho\n  - archival\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().install(tmpRoot);
		const report = await diagnoseHermesIntegration({ hermesHome, hermesRepo: null });
		const providerCheck = report.checks.find((check) => check.id === "provider-config");

		expect(result.success).toBe(false);
		expect(result.message).toContain("not activated");
		expect(result.message).not.toContain("deployed and activated");
		expect(result.warnings.some((w) => w.includes("Could not safely patch Hermes memory.provider"))).toBe(true);
		expect(result.configsPatched ?? []).not.toContain(join(hermesHome, "config.yaml"));
		expect(new HermesAgentConnector().isInstalled()).toBe(false);
		expect(providerCheck?.ok).toBe(false);
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe(
			"model: test\nmemory:\n  - honcho\n  - archival\n",
		);
	});

	it("writes daemon env vars into ~/.hermes/.env when SIGNET_DAEMON_URL is set", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_REPO = hermesRepo;
		process.env.HERMES_HOME = hermesHome;
		process.env.SIGNET_DAEMON_URL = "http://127.0.0.1:9999";
		process.env.SIGNET_TRUSTED_DAEMON_ORIGINS = " https://daemon.example.test:8443 \n";

		const result = await new HermesAgentConnector().install(tmpRoot);

		const envPath = join(hermesHome, ".env");
		expect(result.configsPatched).toContain(envPath);
		expect(existsSync(envPath)).toBe(true);
		const envContent = await Bun.file(envPath).text();
		expect(envContent).toContain("SIGNET_DAEMON_URL=http://127.0.0.1:9999");
		expect(envContent).toContain("SIGNET_TRUSTED_DAEMON_ORIGINS=https://daemon.example.test:8443");
	});

	it("removes legacy inline credentials instead of persisting SIGNET_API_KEY", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_REPO = hermesRepo;
		process.env.HERMES_HOME = hermesHome;
		process.env.SIGNET_DAEMON_URL = "https://daemon.example.test:8443";
		process.env.SIGNET_API_KEY = " sig_sk_hermes_test_secret \n";
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, ".env"), "SIGNET_API_KEY=sig_sk_hermes_test_secret\nSIGNET_TOKEN=legacy-token\n");

		const result = await new HermesAgentConnector().install(tmpRoot);

		const envPath = join(hermesHome, ".env");
		expect(result.configsPatched).toContain(envPath);
		const envContent = await Bun.file(envPath).text();
		expect(envContent).toContain("SIGNET_DAEMON_URL=https://daemon.example.test:8443");
		expect(envContent).not.toContain("SIGNET_API_KEY=");
		expect(envContent).not.toContain("sig_sk_hermes_test_secret");
	});

	it.skipIf(process.platform === "win32")(
		"removes Signet credentials while preserving other provider secrets privately",
		async () => {
			const hermesRepo = join(tmpRoot, "hermes-agent");
			mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
			const hermesHome = join(tmpRoot, ".hermes");
			mkdirSync(hermesHome, { recursive: true });
			const envPath = join(hermesHome, ".env");
			writeFileSync(envPath, "OPENAI_API_KEY=other-secret\n");
			chmodSync(envPath, 0o644);
			process.env.HERMES_REPO = hermesRepo;
			process.env.HERMES_HOME = hermesHome;
			process.env.SIGNET_API_KEY = "sig_sk_hermes_private";

			await new HermesAgentConnector().install(tmpRoot);

			const envContent = await Bun.file(envPath).text();
			expect(envContent).toContain("OPENAI_API_KEY=other-secret");
			expect(envContent).not.toContain("SIGNET_API_KEY=");
			expect(statSync(envPath).mode & 0o777).toBe(0o600);

			chmodSync(envPath, 0o644);
			await new HermesAgentConnector().install(tmpRoot);
			expect(await Bun.file(envPath).text()).toBe(envContent);
			expect(statSync(envPath).mode & 0o777).toBe(0o600);
		},
	);

	it("derives SIGNET_AGENT_WORKSPACE for named agents", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		mkdirSync(join(tmpRoot, "agents", "dot"), { recursive: true });
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_REPO = hermesRepo;
		process.env.HERMES_HOME = hermesHome;
		process.env.SIGNET_AGENT_ID = "dot";

		const result = await new HermesAgentConnector().install(tmpRoot);

		const envContent = await Bun.file(join(hermesHome, ".env")).text();
		expect(result.configsPatched).toContain(join(hermesHome, ".env"));
		expect(envContent).toContain("SIGNET_AGENT_ID=dot");
		expect(envContent).toContain(`SIGNET_AGENT_WORKSPACE=${join(tmpRoot, "agents", "dot")}`);
	});

	it("resolves SIGNET_AGENT_ID from the daemon status when the env var is unset (#1084)", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
			if (String(url).endsWith("/api/status")) {
				return Response.json({ agentId: "research" });
			}
			return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
		}) as typeof fetch;

		try {
			const hermesRepo = join(tmpRoot, "hermes-agent");
			mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
			const hermesHome = join(tmpRoot, ".hermes");
			process.env.HERMES_REPO = hermesRepo;
			process.env.HERMES_HOME = hermesHome;
			delete process.env.SIGNET_AGENT_ID;

			const result = await new HermesAgentConnector().install(tmpRoot);

			expect(result.success).toBe(true);
			const envContent = await Bun.file(join(hermesHome, ".env")).text();
			expect(envContent).toContain("SIGNET_AGENT_ID=research");
			expect(envContent).not.toContain("hermes-agent");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("writes SIGNET_AGENT_ID=default, never the harness name, when the daemon is unreachable (#1084)", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;

		try {
			const hermesRepo = join(tmpRoot, "hermes-agent");
			mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
			const hermesHome = join(tmpRoot, ".hermes");
			process.env.HERMES_REPO = hermesRepo;
			process.env.HERMES_HOME = hermesHome;
			delete process.env.SIGNET_AGENT_ID;

			const result = await new HermesAgentConnector().install(tmpRoot);

			expect(result.success).toBe(true);
			const envContent = await Bun.file(join(hermesHome, ".env")).text();
			expect(envContent).toContain("SIGNET_AGENT_ID=default");
			expect(envContent).not.toContain("hermes-agent");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("heals a stale SIGNET_AGENT_ID=hermes-agent instead of honoring it (#1084)", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
			if (String(url).endsWith("/api/status")) {
				return Response.json({ agentId: "research" });
			}
			return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
		}) as typeof fetch;

		try {
			const hermesRepo = join(tmpRoot, "hermes-agent");
			mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
			const hermesHome = join(tmpRoot, ".hermes");
			process.env.HERMES_REPO = hermesRepo;
			process.env.HERMES_HOME = hermesHome;
			process.env.SIGNET_AGENT_ID = "hermes-agent";

			const result = await new HermesAgentConnector().install(tmpRoot);

			expect(result.success).toBe(true);
			const envContent = await Bun.file(join(hermesHome, ".env")).text();
			expect(envContent).toContain("SIGNET_AGENT_ID=research");
			expect(envContent).not.toContain("SIGNET_AGENT_ID=hermes-agent");
			expect(result.warnings.some((w) => w.includes("harness name, not an agent scope"))).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("uses SDK credentials and verifies named-agent registration with its configured read policy", async () => {
		const originalFetch = globalThis.fetch;
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		let created = false;
		globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
			if (String(url).endsWith("/api/mode")) return Response.json({ requiresAuth: true });
			calls.push({ url: String(url), init });
			if (String(url).endsWith("/api/agents/dot")) {
				return created ? Response.json({ id: "dot" }) : Response.json({ error: "not found" }, { status: 404 });
			}
			created = true;
			return Response.json({ id: "dot" }, { status: 201 });
		}) as typeof fetch;

		try {
			const hermesRepo = join(tmpRoot, "hermes-agent");
			mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
			const hermesHome = join(tmpRoot, ".hermes");
			process.env.HERMES_REPO = hermesRepo;
			process.env.HERMES_HOME = hermesHome;
			process.env.SIGNET_AGENT_ID = "dot";
			delete process.env.SIGNET_API_KEY;
			process.env.SIGNET_API_KEY = "test-token";
			process.env.SIGNET_AGENT_READ_POLICY = "isolated";
			delete process.env.SIGNET_SKIP_AGENT_REGISTER;

			const result = await new HermesAgentConnector().install(tmpRoot);

			expect(result.success).toBe(true);
			expect(calls.filter((call) => call.init?.method === "POST")).toHaveLength(1);
			for (const call of calls) {
				expect(new Headers(call.init?.headers).get("Authorization")).toBe("Bearer test-token");
			}
			expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({
				name: "dot",
				read_policy: "isolated",
				policy_group: null,
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("does not try to create a named agent when the existence check fails with non-404", async () => {
		const originalFetch = globalThis.fetch;
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
			if (String(url).endsWith("/api/mode")) return Response.json({ requiresAuth: true });
			calls.push({ url: String(url), init });
			return new Response("unauthorized", { status: 401 });
		}) as typeof fetch;

		try {
			const hermesRepo = join(tmpRoot, "hermes-agent");
			mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
			const hermesHome = join(tmpRoot, ".hermes");
			process.env.HERMES_REPO = hermesRepo;
			process.env.HERMES_HOME = hermesHome;
			process.env.SIGNET_AGENT_ID = "dot";
			delete process.env.SIGNET_SKIP_AGENT_REGISTER;

			const result = await new HermesAgentConnector().install(tmpRoot);

			expect(result.success).toBe(true);
			expect(calls).toHaveLength(1);
			expect(calls[0]?.url).toContain("/api/agents/dot");
			expect(result.warnings.some((w) => w.includes("HTTP 401"))).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("Hermes Agent bundled plugin", () => {
	it("advertises canonical Signet memory tool names", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");

		expect(plugin).toContain('"name": "memory_search"');
		expect(plugin).toContain('"name": "memory_store"');
		expect(plugin).toContain('"name": "memory_get"');
		expect(plugin).toContain('"name": "memory_list"');
		expect(plugin).toContain('"name": "signet_session_search"');
		expect(plugin).not.toContain('"name": "signet_search"');
		expect(plugin).not.toContain('"name": "session_search"');
		expect(plugin).toContain('if tool_name in ("memory_search", "recall", "signet_search")');
		expect(plugin).toContain('if tool_name == "signet_session_search"');
	});

	it("matches the shared recall request vectors exposed by Hermes", () => {
		const clientPath = join(import.meta.dir, "hermes-plugin", "client.py");
		const contractPath = join(import.meta.dir, "../../../platform/core/contracts/recall-request-v1.json");
		const script = `
import importlib.util
import json
import sys

spec = importlib.util.spec_from_file_location("signet_client", sys.argv[1])
module = importlib.util.module_from_spec(spec)
__import__('sys').path.insert(0, str(__import__('pathlib').Path(spec.origin).parent)); spec.loader.exec_module(module)
with open(sys.argv[2], encoding="utf-8") as handle:
    contract = json.load(handle)

mapping = {
    "project": "project",
    "type": "memory_type",
    "tags": "tags",
    "who": "who",
    "pinned": "pinned",
    "importance_min": "importance_min",
    "since": "since",
    "until": "until",
    "keywordQuery": "keyword_query",
    "aggregate": "aggregate",
    "aggregateBudget": "aggregate_budget",
    "saveAggregate": "save_aggregate",
}
for vector in contract["vectors"]:
    if "hermes" not in vector["clients"]:
        continue
    options = vector["options"]
    kwargs = {"limit": options.get("limit")}
    kwargs.update({target: options[source] for source, target in mapping.items() if source in options})
    actual = module._build_recall_request_body(vector["query"], **kwargs)
    if actual != vector["expected"]:
        raise AssertionError(f"{vector['name']}: {actual!r} != {vector['expected']!r}")
`;
		const result = spawnSync(
			process.env.PYTHON?.trim() || resolveTestPythonPath(),
			["-c", script, clientPath, contractPath],
			{
				encoding: "utf-8",
			},
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
	});

	it("returns Signet tool schemas before daemon initialization", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");
		const schemasFn = plugin.slice(plugin.indexOf("def get_tool_schemas"), plugin.indexOf("def handle_tool_call"));

		expect(schemasFn).toContain("return list(ALL_TOOL_SCHEMAS)");
		expect(schemasFn).not.toContain("if not self._client");
		expect(plugin).toContain('return json.dumps({"error": "Signet daemon is not connected."})');
	});

	it("matches latest Hermes memory-provider lifecycle signatures", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");

		expect(plugin).toContain("def on_session_switch(");
		expect(plugin).toContain("new_session_id: str");
		expect(plugin).toContain('parent_session_id: str = ""');
		expect(plugin).toContain("reset: bool = False");
		expect(plugin).toContain("**kwargs: Any");
		expect(plugin).toContain("self._begin_session(new_session_id)");
		expect(plugin).toContain("self._transcript_lines = []");
		expect(plugin).toContain("metadata: Optional[Dict[str, Any]] = None");
		expect(plugin).toContain('metadata.get("write_origin", "")');
		expect(plugin).toContain('metadata.get("tool_call_id", "")');
		expect(plugin).toContain("source_type=HERMES_MEMORY_SOURCE_TYPE");
		expect(plugin).toContain('self._inject_cache = ""');
		expect(plugin).toContain("self._prefetch_generation += 1");
	});

	it("keeps stable and dynamic session context on separate Hermes paths", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");
		const initialization = plugin.slice(plugin.indexOf("def initialize"), plugin.indexOf("def system_prompt_block"));
		const promptBlock = plugin.slice(plugin.indexOf("def system_prompt_block"), plugin.indexOf("def prefetch"));
		const prefetch = plugin.slice(plugin.indexOf("def prefetch"), plugin.indexOf("def _await_session"));

		expect(initialization).toContain('result.get("stableSystemPrompt")');
		expect(initialization).toContain('result.get("dynamicContext", "")');
		expect(initialization).toContain("self._session_prefetch_result =");
		expect(promptBlock).toContain("deterministic");
		expect(prefetch).toContain(
			"parts = [self._session_prefetch_result, self._prefetch_result, self._notification_result, clock]",
		);
		expect(prefetch).toContain('self._session_prefetch_result = ""');
		expect(plugin).toContain("def _strip_internal_memory_context");
	});

	it("serializes the canonical IPv4 loopback URL when localhost resolves IPv6-first", () => {
		const clientPath = join(import.meta.dir, "hermes-plugin", "client.py");
		const script = `
import importlib.util
import os
import sys

spec = importlib.util.spec_from_file_location("signet_client", sys.argv[1])
module = importlib.util.module_from_spec(spec)
__import__('sys').path.insert(0, str(__import__('pathlib').Path(spec.origin).parent)); spec.loader.exec_module(module)
expected_url = os.environ["SIGNET_DAEMON_URL"]
module.ConnectorRegistry().set("hermes-agent", {"url": expected_url.replace("127.0.0.1", "localhost"), "agentId": "default"})
assert module.SignetClient().base_url == expected_url
os.environ["SIGNET_DAEMON_URL"] = "http://127.0.0.1:1"
os.environ["SIGNET_HOST"] = "::1"
os.environ["SIGNET_PORT"] = "3850"
assert module.SignetClient().base_url == expected_url
`;

		const result = spawnSync(process.env.PYTHON?.trim() || resolveTestPythonPath(), ["-c", script, clientPath], {
			encoding: "utf-8",
		});

		expect(result.status, result.stderr || result.stdout).toBe(0);
	});

	it("serializes claim-only session-start recovery for the daemon (#1243)", () => {
		const clientPath = join(import.meta.dir, "hermes-plugin", "client.py");
		const script = `
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("signet_client", sys.argv[1])
module = importlib.util.module_from_spec(spec)
__import__('sys').path.insert(0, str(__import__('pathlib').Path(spec.origin).parent)); spec.loader.exec_module(module)
module.ConnectorRegistry().set("hermes-agent",{"url":__import__("os").environ["SIGNET_DAEMON_URL"],"agentId":"agent-a"})
client = module.SignetClient(agent_id="agent-a", harness="hermes-agent")
calls = []
def post(path, body, **kwargs):
    calls.append({"path": path, "body": body, "kwargs": kwargs})
    return {"sessionKnown": True}
client._post = post
result = client.session_start("active-session", project="/tmp/project", claim_only=True)
assert result == {"sessionKnown": True}
assert calls == [{
    "path": "/api/hooks/session-start",
    "body": {
        "harness": "hermes-agent",
        "sessionKey": "active-session",
        "project": "/tmp/project",
        "agentId": "agent-a",
        "claimOnly": True,
    },
    "kwargs": {"timeout": 15},
}]
`;

		const result = spawnSync(process.env.PYTHON?.trim() || resolveTestPythonPath(), ["-c", script, clientPath], {
			encoding: "utf-8",
		});

		expect(result.status, result.stderr || result.stdout).toBe(0);
	});

	it("sends claim-only session-start recovery without injecting it into an active Hermes session (#1243)", () => {
		const fixture = join(tmpRoot, "python-claim-only-recovery-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"import json",
					"from plugins.memory.signet import SignetMemoryProvider",
					"class FakeClient:",
					"    def __init__(self): self.calls = []",
					"    def user_prompt_submit(self, *args, **kwargs): return {'sessionKnown': False}",
					"    def session_start(self, *args, **kwargs):",
					"        self.calls.append({'args': args, 'kwargs': kwargs})",
					"        return {'sessionKnown': True, 'inject': 'must not be injected'}",
					"provider = SignetMemoryProvider()",
					"provider._client = FakeClient()",
					"provider._session_initialized = True",
					"provider._session_key = 'active-session'",
					"provider._project = '/tmp/project'",
					"assert provider.prefetch('restart recovery') == ''",
					"provider._prefetch_thread.join(1)",
					"assert provider._client.calls == [{'args': ('active-session',), 'kwargs': {'project': '/tmp/project', 'claim_only': True}}]",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
	});

	it("accepts latest Hermes lifecycle calls with the daemon offline", () => {
		const fixture = join(tmpRoot, "python-lifecycle-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(
			join(fixture, "agent", "memory_provider.py"),
			[
				"class MemoryProvider:",
				"    def on_session_switch(self, new_session_id, *, parent_session_id='', reset=False, **kwargs): pass",
				"    def on_memory_write(self, action, target, content, metadata=None): pass",
				"",
			].join("\n"),
		);

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"from plugins.memory.signet import SignetMemoryProvider",
					"provider = SignetMemoryProvider()",
					"provider.on_session_switch('new-session', parent_session_id='old-session', reset=True, cwd='/tmp/project')",
					"provider.on_memory_write('add', 'memory', 'durable fact', metadata={'write_origin': 'assistant_tool'})",
					"print(provider._session_key)",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("new-session");
	});

	it("uses Hermes memory-write metadata as Signet provenance", () => {
		const fixture = join(tmpRoot, "python-metadata-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"import json",
					"from plugins.memory.signet import SignetMemoryProvider",
					"class FakeClient:",
					"    def __init__(self): self.calls = []",
					"    def remember(self, content, **kwargs): self.calls.append({'content': content, **kwargs}); return {'id': 'memory-id', 'content': content}",
					"provider = SignetMemoryProvider()",
					"provider._client = FakeClient()",
					"provider._project = '/tmp/project'",
					"provider._session_key = 'session-a'",
					"provider.on_memory_write('add', 'memory', 'durable fact', metadata={'write_origin': 'assistant_tool', 'execution_context': 'foreground', 'platform': 'cli', 'session_id': 'session-a', 'tool_call_id': 'call-123'})",
					"assert provider.flush_mirror_writes()",
					"provider._client.calls and print(json.dumps(provider._client.calls[0], sort_keys=True))",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain('"source_type": "hermes-memory-write"');
		expect(result.stdout).toContain('"source_id": "call-123"');
		expect(result.stdout).toContain('"project": "/tmp/project"');
		expect(result.stdout).toContain('"origin:assistant_tool"');
		expect(result.stdout).toContain('"context:foreground"');
		expect(result.stdout).toContain('"platform:cli"');
		expect(result.stdout).toContain('"session:session-a"');
	});

	it("mirrors add, replace, and remove in order without reviving stale context", () => {
		const fixture = join(tmpRoot, "python-memory-mirror-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"import json",
					"from plugins.memory.signet import SignetMemoryProvider",
					"class FakeClient:",
					"    def __init__(self): self.rows = []; self.mutations = []",
					"    def search(self, query, **kwargs):",
					"        return [row for row in self.rows if row.get('active') and query in row['content']]",
					"    def recall(self, query, **kwargs): return {'results': self.search(query, **kwargs)}",
					"    def remember(self, content, **kwargs):",
					"        old_id = kwargs.get('supersedes')",
					"        if old_id:",
					"            for row in self.rows:",
					"                if row['id'] == old_id: row['active'] = False",
					"            memory_id = 'replacement'",
					"            self.mutations.append(('replace', old_id, memory_id))",
					"        else:",
					"            memory_id = 'original'",
					"            self.mutations.append(('add', memory_id))",
					"        self.rows.append({'id': memory_id, 'content': content, 'tags': kwargs['tags'], 'source_id': kwargs['source_id'], 'active': True})",
					"        return {'id': memory_id, 'content': content}",
					"    def forget_memory(self, memory_id, **kwargs):",
					"        for row in self.rows:",
					"            if row['id'] == memory_id: row['active'] = False",
					"        self.mutations.append(('remove', memory_id))",
					"        return {'id': memory_id, 'status': 'deleted'}",
					"provider = SignetMemoryProvider()",
					"provider._client = FakeClient()",
					"provider._project = '/tmp/project'",
					"provider._session_key = 'session-a'",
					"metadata = {'session_id': 'session-a', 'tool_call_id': 'batch-call'}",
					"provider.on_memory_write('add', 'memory', 'old preference', metadata=metadata)",
					"provider.on_memory_write('replace', 'memory', 'new preference', metadata={**metadata, 'old_text': 'old preference'})",
					"provider.on_memory_write('replace', 'memory', 'new preference', metadata={**metadata, 'old_text': 'old preference'})",
					"provider.on_memory_write('remove', 'memory', '', metadata={**metadata, 'old_text': 'new preference'})",
					"provider.on_memory_write('remove', 'memory', '', metadata={**metadata, 'old_text': 'new preference'})",
					"assert provider.flush_mirror_writes()",
					"assert provider._client.mutations == [('add', 'original'), ('replace', 'original', 'replacement'), ('remove', 'replacement')]",
					"assert [row['content'] for row in provider._client.rows] == ['old preference', 'new preference']",
					"assert not any(row['active'] for row in provider._client.rows)",
					"assert provider._client.recall('preference')['results'] == []",
					"print(json.dumps(provider._client.mutations))",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toContain("replace");
		expect(result.stdout).toContain("remove");
	});

	it("does not save a memory for Hermes delegation", () => {
		const fixture = join(tmpRoot, "python-delegation-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"import json, time",
					"from plugins.memory.signet import SignetMemoryProvider",
					"class FakeClient:",
					"    def __init__(self): self.remember_calls = []; self.notification_calls = []",
					"    def remember(self, content, **kwargs): self.remember_calls.append({'content': content, **kwargs})",
					"    def notifications(self, session_key, hook, **kwargs): self.notification_calls.append({'session_key': session_key, 'hook': hook, **kwargs}); return {}",
					"provider = SignetMemoryProvider()",
					"provider._client = FakeClient()",
					"provider._project = '/tmp/delegated-project'",
					"provider._session_key = 'parent-session'",
					"provider.on_delegation('inspect branch', 'found the issue', child_session_id='child-session')",
					"for _ in range(50):",
					"    if provider._client.notification_calls: break",
					"    time.sleep(0.02)",
					"print(json.dumps({'remember_calls': provider._client.remember_calls, 'notification_calls': provider._client.notification_calls}, sort_keys=True))",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
		const output = JSON.parse(result.stdout) as {
			remember_calls: unknown[];
			notification_calls: Array<{ hook: string }>;
		};
		expect(output.remember_calls).toEqual([]);
		expect(output.notification_calls).toHaveLength(1);
		expect(output.notification_calls[0]?.hook).toBe("on_delegation");
	});

	it("registers Signet tools with a Hermes-style memory manager before daemon initialization", () => {
		const fixture = join(tmpRoot, "python-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");
		writeFileSync(
			join(fixture, "agent", "memory_manager.py"),
			[
				"class MemoryManager:",
				"    def __init__(self):",
				"        self._tool_to_provider = {}",
				"    def add_provider(self, provider):",
				"        for schema in provider.get_tool_schemas():",
				"            self._tool_to_provider[schema['name']] = provider",
				"    def get_all_tool_names(self):",
				"        return set(self._tool_to_provider.keys())",
				"    def has_tool(self, name):",
				"        return name in self._tool_to_provider",
				"",
			].join("\n"),
		);

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"from plugins.memory.signet import SignetMemoryProvider",
					"from agent.memory_manager import MemoryManager",
					"provider = SignetMemoryProvider()",
					"manager = MemoryManager()",
					"manager.add_provider(provider)",
					"names = manager.get_all_tool_names()",
					"assert 'memory_search' in names",
					"assert 'signet_session_search' in names",
					"assert 'session_search' not in names",
					"assert 'recall' in names",
					"assert manager.has_tool('memory_store')",
					"assert manager.has_tool('signet_session_search')",
					"print(','.join(sorted(names)))",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("memory_search");
		expect(result.stdout).toContain("signet_session_search");
		expect(result.stdout).not.toContain(",session_search,");
		expect(result.stdout).toContain("remember");
	});

	it("imports the client from a Hermes user-installed provider namespace", () => {
		const fixture = join(tmpRoot, "python-user-fixture");
		const pluginDir = join(fixture, "plugins", "signet");
		cpSync(join(import.meta.dir, "hermes-plugin"), pluginDir, { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"import importlib.util, sys, types",
					"from pathlib import Path",
					`root = Path(${JSON.stringify(fixture)})`,
					"provider_dir = root / 'plugins' / 'signet'",
					"sys.path.insert(0, str(root))",
					"parent = types.ModuleType('_hermes_user_memory')",
					"parent.__path__ = [str(root / 'plugins')]",
					"sys.modules['_hermes_user_memory'] = parent",
					"client_spec = importlib.util.spec_from_file_location('_hermes_user_memory.signet.client', provider_dir / 'client.py')",
					"client_mod = importlib.util.module_from_spec(client_spec)",
					"sys.modules['_hermes_user_memory.signet.client'] = client_mod",
					"client_spec.loader.exec_module(client_mod)",
					"spec = importlib.util.spec_from_file_location('_hermes_user_memory.signet', provider_dir / '__init__.py', submodule_search_locations=[str(provider_dir)])",
					"mod = importlib.util.module_from_spec(spec)",
					"sys.modules['_hermes_user_memory.signet'] = mod",
					"__import__('sys').path.insert(0, str(__import__('pathlib').Path(spec.origin).parent)); spec.loader.exec_module(mod)",
					"assert mod.SignetClient is not None",
					"provider = mod.SignetMemoryProvider()",
					"assert any(schema['name'] == 'memory_search' for schema in provider.get_tool_schemas())",
					"print(mod.SignetClient.__name__)",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("SignetClient");
	});

	it("does not force agentId into explicit recall requests", () => {
		const client = readFileSync(join(import.meta.dir, "hermes-plugin", "client.py"), "utf-8");

		expect(client).toContain('agent_id=self._agent_id if agent_scoped else ""');
		expect(client).toContain('"agentId": agent_id');
		expect(client).not.toContain('"agentId": self._agent_id,\\n        }\\n        if min_score');
	});

	it("lets explicit recall requests opt into agent scoping", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");

		expect(plugin).toContain('"agent_scoped"');
		expect(plugin).toContain("scope recall to SIGNET_AGENT_ID");
		expect(plugin).toContain('agent_scoped=bool(search_args.get("agent_scoped", False))');
	});

	it("exposes signet_session_search as a dedicated transcript search tool", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");
		const client = readFileSync(join(import.meta.dir, "hermes-plugin", "client.py"), "utf-8");

		expect(plugin).toContain("SESSION_SEARCH_SCHEMA");
		expect(plugin).toContain('"description": "Search active or completed Signet session transcripts."');
		expect(plugin).not.toContain('"expand":');
		expect(plugin).toContain("self._client.session_search(");
		expect(client).toContain("def session_search(");
		expect(client).toContain('self._post("/api/sessions/search", body, timeout=_RECALL_TIMEOUT_SECS)');
		expect(client).not.toContain("expand: bool");
		expect(client).not.toContain('body["expand"]');
	});

	it("defaults the Signet session search to the configured agent scope", () => {
		const fixture = join(tmpRoot, "python-session-search-client-fixture");
		const pluginDir = join(fixture, "plugins", "signet");
		cpSync(join(import.meta.dir, "hermes-plugin"), pluginDir, { recursive: true });

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"import importlib.util, json, types",
					"from pathlib import Path",
					`root = Path(${JSON.stringify(fixture)})`,
					"spec = importlib.util.spec_from_file_location('signet_client', root / 'plugins' / 'signet' / 'client.py')",
					"mod = importlib.util.module_from_spec(spec)",
					"__import__('sys').path.insert(0, str(__import__('pathlib').Path(spec.origin).parent)); spec.loader.exec_module(mod)",
					"mod.ConnectorRegistry().set('hermes-agent', {'url': __import__('os').environ['SIGNET_DAEMON_URL'], 'agentId': 'research-agent'})",
					"client = mod.SignetClient(agent_id='research-agent', harness='hermes-agent')",
					"calls = []",
					"def fake_post(path, body, **kwargs):",
					"    calls.append({'path': path, 'body': body, 'kwargs': kwargs})",
					"    return {'hits': []}",
					"client._post = fake_post",
					"client.session_search('Juniper trunk ports')",
					"client.session_search('other lane', agent_id='explicit-agent')",
					"print(json.dumps(calls, sort_keys=True))",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8" },
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain('"path": "/api/sessions/search"');
		expect(result.stdout).toContain('"agentId": "research-agent"');
		expect(result.stdout).toContain('"agentId": "explicit-agent"');
	});

	it("sends mirror lineage, visibility, and audit provenance to the daemon", () => {
		const clientPath = join(import.meta.dir, "hermes-plugin", "client.py");
		const script = `
import importlib.util

spec = importlib.util.spec_from_file_location("signet_client", __import__("sys").argv[1])
module = importlib.util.module_from_spec(spec)
__import__('sys').path.insert(0, str(__import__('pathlib').Path(spec.origin).parent)); spec.loader.exec_module(module)
module.ConnectorRegistry().set("hermes-agent",{"url":__import__("os").environ["SIGNET_DAEMON_URL"],"agentId":"research-agent"})
client = module.SignetClient(agent_id="research-agent", harness="hermes-agent")
posts = []
deletes = []
gets = []
def fake_post(path, body, **kwargs):
    posts.append((path, body, kwargs))
    return {"id": "replacement-id", "content": body.get("content", "")}
def fake_delete(path, **kwargs):
    deletes.append((path, kwargs))
    return {"status": "deleted"}
def fake_get(path, **kwargs):
    gets.append((path, kwargs))
    return {"results": []}
client._post = fake_post
client._delete = fake_delete
client._get = fake_get
client.remember(
    "new preference",
    project="/tmp/project",
    visibility="global",
    source_type="hermes-memory-write",
    source_id="call-123:replace:abc",
    idempotency_key="hermes-memory-write:operation",
    supersedes="old-id",
    reason="Hermes built-in memory replacement",
    session_id="session-a",
    request_id="request-a",
)
client.supersede_memory(
    "old-id",
    "replacement-id",
    reason="Hermes built-in memory replacement",
    session_id="session-a",
    request_id="request-a",
)
client.forget_memory(
    "replacement-id",
    reason="Hermes built-in memory removal",
    session_id="session-a",
    request_id="request-b",
)
client.search("new preference", tags="hermes-builtin", project="/tmp/project")
assert posts[0][0] == "/api/memory/remember"
assert posts[0][1]["agentId"] == "research-agent"
assert posts[0][1]["visibility"] == "global"
assert posts[0][1]["supersedes"] == "old-id"
assert posts[0][1]["idempotencyKey"] == "hermes-memory-write:operation"
assert posts[0][2]["extra_headers"] == {
    "x-signet-session-id": "session-a",
    "x-signet-request-id": "request-a",
}
assert posts[1] == (
    "/api/memories/old-id/supersede",
    {"superseded_by": "replacement-id", "reason": "Hermes built-in memory replacement"},
    {"extra_headers": {"x-signet-session-id": "session-a", "x-signet-request-id": "request-a"}},
)
assert deletes[0] == (
    "/api/memory/replacement-id?reason=Hermes+built-in+memory+removal",
    {"extra_headers": {"x-signet-session-id": "session-a", "x-signet-request-id": "request-b"}},
)
assert gets[0][0] == "/api/memory/search?q=new%20preference&limit=10&tags=hermes-builtin&project=%2Ftmp%2Fproject"
`;

		const result = spawnSync(resolveTestPythonPath(), ["-c", script, clientPath], { encoding: "utf-8" });

		expect(result.status, result.stderr || result.stdout).toBe(0);
	});

	it("uses longer timeouts for recall paths", () => {
		const client = readFileSync(join(import.meta.dir, "hermes-plugin", "client.py"), "utf-8");

		expect(client).toContain("_RECALL_TIMEOUT_SECS = 30");
		expect(client).toContain("timeout=_LONG_TIMEOUT_SECS,");
		expect(client).toMatch(/def user_prompt_submit[\s\S]+timeout=_RECALL_TIMEOUT_SECS,/);
		expect(client).toContain('self._post("/api/memory/recall", body, timeout=_RECALL_TIMEOUT_SECS)');
	});

	it("treats malformed recall scores as zero during score_min filtering", () => {
		const client = readFileSync(join(import.meta.dir, "hermes-plugin", "client.py"), "utf-8");

		expect(client).toContain("def _safe_score(value: Any) -> float:");
		expect(client).toContain("except (TypeError, ValueError):");
		expect(client).toContain('if not isinstance(row, dict) or _safe_score(row.get("score")) >= score_min');
	});

	it("does not expose hard-delete force to Hermes memory_forget", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");
		const client = readFileSync(join(import.meta.dir, "hermes-plugin", "client.py"), "utf-8");

		expect(plugin).toContain('"description": "Soft-delete a memory by ID."');
		expect(plugin).not.toContain('"force"');
		expect(plugin).not.toContain("force=bool");
		expect(client).toContain("def forget_memory(");
		expect(client).not.toContain("force: bool");
		expect(client).not.toContain('"force": "true"');
	});

	it("exposes the complete Signet memory_store schema", () => {
		const plugin = readFileSync(join(import.meta.dir, "hermes-plugin", "__init__.py"), "utf-8");
		const client = readFileSync(join(import.meta.dir, "hermes-plugin", "client.py"), "utf-8");

		expect(plugin).toContain('"hints"');
		expect(plugin).toContain('"required": ["content", "hints"]');
		expect(plugin).toContain('"minItems": 1');
		expect(plugin).toContain('"transcript"');
		expect(plugin).toContain('"review_after"');
		expect(plugin).toContain('"structured"');
		expect(plugin).toContain('"entityName"');
		expect(plugin).toContain('"attributes"');
		expect(plugin).toContain("Prospective recall hints");
		expect(plugin).toContain('hints = _string_list(store_args.get("hints"))');
		expect(plugin).toContain("Missing required parameter: hints");
		expect(plugin).toContain('transcript=str(store_args.get("transcript", "") or "")');
		expect(plugin).toContain("structured=structured");
		expect(plugin).toContain('review_after=str(store_args.get("review_after", "") or "")');
		expect(client).toContain("hints: Optional[List[str]] = None");
		expect(client).toContain('review_after: str = ""');
		expect(client).toContain('body["hints"] = hints');
		expect(client).toContain('body["transcript"] = transcript');
		expect(client).toContain('body["structured"] = structured');
		expect(client).toContain('body["reviewAfter"] = review_after');
		expect(client).toContain('_safe_score(row.get("score"))');
		expect(client).toContain('"noHits": len(kept) == 0');
		expect(plugin).toContain('agent_id not in ("default",)');
	});
});

describe("HermesAgentConnector config line endings", () => {
	it.each([
		["", "\n"],
		["\n", "\n"],
		["\n\n\n", "\n"],
		["\r\n\r\n", "\n"],
		["\n\t\n\n", "\n\t\n"],
	])("ends the config after a file ending in %j", async (tail, end) => {
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_HOME = hermesHome;
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), `memory:\n  provider: other${tail}`);
		await new HermesAgentConnector().install(tmpRoot);
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe(`memory:\n  provider: signet${end}`);
	});

	it("reads a config with 300,000 blank lines in linear time", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_HOME = hermesHome;
		mkdirSync(hermesHome, { recursive: true });
		const config = join(hermesHome, "config.yaml");
		writeFileSync(config, `model: test${"\n".repeat(300_000)}memory:\n  provider:${"\t".repeat(300_000)}other\n`);
		const started = performance.now();
		await new HermesAgentConnector().install(tmpRoot);
		expect(performance.now() - started).toBeLessThan(10_000);
		expect(readFileSync(config, "utf-8")).toEndWith("\nmemory:\n  provider: signet\n");
	}, 60_000);
});

describe("HermesAgentConnector profile ownership boundaries", () => {
	it("resolves targeted profiles below HERMES_HOME", async () => {
		const userHome = join(tmpRoot, "profile-user-home");
		const hermesHome = join(tmpRoot, "custom-hermes-home");
		process.env.HOME = userHome;
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector({ profile: "named" }).install(join(userHome, ".agents"));
		const profileHome = join(hermesHome, "profiles", "named");

		expect(result.success).toBe(true);
		expect(existsSync(join(profileHome, "plugins", "signet", "__init__.py"))).toBe(true);
		expect(existsSync(join(profileHome, "config.yaml"))).toBe(true);
		expect(existsSync(join(userHome, ".hermes", "profiles", "named"))).toBe(false);
	});

	it("accepts a relative HERMES_HOME for targeted profiles", async () => {
		const userHome = join(tmpRoot, "relative-profile-user-home");
		const hermesHome = join(tmpRoot, "relative-hermes-home");
		process.env.HOME = userHome;
		process.env.HERMES_HOME = relative(process.cwd(), hermesHome);

		const result = await new HermesAgentConnector({ profile: "named" }).install(join(userHome, ".agents"));

		expect(result.success).toBe(true);
		expect(existsSync(join(hermesHome, "profiles", "named", "config.yaml"))).toBe(true);
	});

	it("rejects a symlinked profile home before touching the victim directory", async () => {
		const home = join(tmpRoot, "profile-home");
		const victim = join(tmpRoot, "victim");
		mkdirSync(join(home, ".hermes", "profiles"), { recursive: true });
		mkdirSync(victim, { recursive: true });
		symlinkSync(victim, join(home, ".hermes", "profiles", "escape"));
		process.env.HOME = home;
		delete process.env.HERMES_HOME;
		await expect(new HermesAgentConnector({ profile: "escape" }).install(join(home, ".agents"))).rejects.toThrow(
			/(symlinked|escapes validated root)/,
		);
		expect(existsSync(join(victim, "plugins"))).toBe(false);
	});

	it("rejects a symlinked profile plugin directory", async () => {
		const home = join(tmpRoot, "profile-plugin-home");
		const profile = join(home, ".hermes", "profiles", "escape");
		const victim = join(tmpRoot, "plugin-victim");
		mkdirSync(profile, { recursive: true });
		mkdirSync(victim, { recursive: true });
		symlinkSync(victim, join(profile, "plugins"));
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		const result = await new HermesAgentConnector({ profile: "escape" }).install(join(home, ".agents"));

		expect(result.success).toBe(false);
		expect(result.warnings?.some((warning) => /symlinked|escapes validated root/.test(warning))).toBe(true);
		expect(existsSync(join(victim, "signet"))).toBe(false);
	});

	it("does not follow a symlinked profile config", async () => {
		const home = join(tmpRoot, "profile-config-home");
		const profile = join(home, ".hermes", "profiles", "escape");
		const victimConfig = join(tmpRoot, "config-victim.yaml");
		const original = "memory:\n  provider: honcho\n";
		mkdirSync(profile, { recursive: true });
		writeFileSync(victimConfig, original);
		symlinkSync(victimConfig, join(profile, "config.yaml"));
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		await expect(new HermesAgentConnector({ profile: "escape" }).install(join(home, ".agents"))).rejects.toThrow(
			/symlinked|escapes validated root/,
		);
		expect(readFileSync(victimConfig, "utf8")).toBe(original);
	});

	it("rejects a symlinked profile config even when its target stays inside", async () => {
		const home = join(tmpRoot, "profile-internal-symlink-home");
		const profile = join(home, ".hermes", "profiles", "escape");
		const internalConfig = join(profile, "internal.yaml");
		const original = "memory:\n  provider: honcho\n";
		mkdirSync(profile, { recursive: true });
		writeFileSync(internalConfig, original);
		symlinkSync(internalConfig, join(profile, "config.yaml"));
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		await expect(new HermesAgentConnector({ profile: "escape" }).install(join(home, ".agents"))).rejects.toThrow(
			/symlinked/,
		);
		expect(readFileSync(internalConfig, "utf8")).toBe(original);
	});

	it("does not follow a symlinked profile install marker", async () => {
		const home = join(tmpRoot, "profile-marker-home");
		const profile = join(home, ".hermes", "profiles", "escape");
		const plugin = join(profile, "plugins", "signet");
		const victimMarker = join(tmpRoot, "marker-victim.json");
		const original = "preserve this marker\n";
		mkdirSync(plugin, { recursive: true });
		writeFileSync(victimMarker, original);
		symlinkSync(victimMarker, join(plugin, "signet.install.json"));
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		const result = await new HermesAgentConnector({ profile: "escape" }).install(join(home, ".agents"));

		expect(result.success).toBe(false);
		expect(readFileSync(victimMarker, "utf8")).toBe(original);
	});

	it("does not follow a dangling symlinked provider backup", async () => {
		const home = join(tmpRoot, "profile-backup-home");
		const profile = join(home, ".hermes", "profiles", "escape");
		const victimBackup = join(tmpRoot, "backup-victim.json");
		mkdirSync(profile, { recursive: true });
		writeFileSync(join(profile, "config.yaml"), "memory:\n  provider: honcho\n");
		symlinkSync(victimBackup, join(profile, "signet.provider.backup.json"));
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		await expect(new HermesAgentConnector({ profile: "escape" }).install(join(home, ".agents"))).rejects.toThrow(
			/symlinked|escapes validated root|ENOENT/,
		);
		expect(existsSync(victimBackup)).toBe(false);
	});

	it("removes only an owned targeted profile plugin", async () => {
		const home = join(tmpRoot, "profile-uninstall-home");
		const profile = join(home, ".hermes", "profiles", "owned");
		mkdirSync(profile, { recursive: true });
		writeFileSync(join(profile, "config.yaml"), "memory:\n  provider: honcho\n");
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		const connector = new HermesAgentConnector({ profile: "owned" });
		const install = await connector.install(join(home, ".agents"));
		const result = await connector.uninstall(join(home, ".agents"));

		expect(install.success).toBe(true);
		expect(result.filesRemoved).toContain(join(profile, "plugins", "signet"));
		expect(existsSync(join(profile, "plugins", "signet"))).toBe(false);
		expect(existsSync(join(profile, "signet.provider.backup.json"))).toBe(false);
		expect(readFileSync(join(profile, "config.yaml"), "utf8")).toContain("provider: honcho");
	});

	it("does not uninstall a targeted profile with a repo-owned marker", async () => {
		const home = join(tmpRoot, "profile-wrong-marker-home");
		const profile = join(home, ".hermes", "profiles", "owned");
		mkdirSync(profile, { recursive: true });
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		const connector = new HermesAgentConnector({ profile: "owned" });
		await connector.install(join(home, ".agents"));
		forgetLedger();
		const markerPath = join(profile, "plugins", "signet", "signet.install.json");
		const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { targetKind: string };
		marker.targetKind = "repo";
		writeFileSync(markerPath, JSON.stringify(marker));

		const result = await connector.uninstall(join(home, ".agents"));

		expect(result.filesRemoved).toEqual([]);
		expect(existsSync(join(profile, "plugins", "signet"))).toBe(true);
	});

	it("does not trust a symlinked user install marker during uninstall", async () => {
		const home = join(tmpRoot, "symlink-marker-uninstall-home");
		const hermesHome = join(home, ".hermes");
		const plugin = join(hermesHome, "plugins", "signet");
		const victimMarker = join(tmpRoot, "symlink-marker-uninstall-victim.json");
		const marker = JSON.stringify({
			connector: "@signet/connector-hermes-agent",
			schemaVersion: 1,
			connectorVersion: "0.228.8",
			sourceHash: "fixture",
			targetKind: "user",
			installedAt: "2026-09-30T00:00:00.000Z",
		});
		mkdirSync(plugin, { recursive: true });
		writeFileSync(victimMarker, marker);
		symlinkSync(victimMarker, join(plugin, "signet.install.json"));
		process.env.HOME = home;
		process.env.HERMES_HOME = hermesHome;
		delete process.env.HERMES_REPO;

		const result = await new HermesAgentConnector().uninstall(tmpRoot);

		expect(result.filesRemoved).toEqual([]);
		expect(existsSync(plugin)).toBe(true);
		expect(readFileSync(victimMarker, "utf8")).toBe(marker);
	});

	it("does not uninstall a repo plugin with a user-owned marker", async () => {
		const home = join(tmpRoot, "repo-wrong-marker-home");
		const hermesRepo = join(tmpRoot, "repo-wrong-marker-hermes");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HOME = home;
		process.env.HERMES_REPO = hermesRepo;
		delete process.env.HERMES_HOME;

		const connector = new HermesAgentConnector();
		await connector.install(join(home, ".agents"));
		forgetLedger();
		const plugin = join(hermesRepo, "plugins", "memory", "signet");
		const markerPath = join(plugin, "signet.install.json");
		const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { targetKind: string };
		marker.targetKind = "user";
		writeFileSync(markerPath, JSON.stringify(marker));

		await expect(connector.uninstall(join(home, ".agents"))).rejects.toThrow(/unowned Hermes plugin path/);
		expect(existsSync(plugin)).toBe(true);
	});

	it("does not follow symlinked entries while removing a targeted profile plugin", async () => {
		const home = join(tmpRoot, "profile-uninstall-symlink-home");
		const profile = join(home, ".hermes", "profiles", "owned");
		const victim = join(tmpRoot, "profile-uninstall-victim");
		mkdirSync(profile, { recursive: true });
		mkdirSync(victim, { recursive: true });
		process.env.HOME = home;
		delete process.env.HERMES_HOME;

		const connector = new HermesAgentConnector({ profile: "owned" });
		await connector.install(join(home, ".agents"));
		forgetLedger();
		const plugin = join(profile, "plugins", "signet");
		symlinkSync(victim, join(plugin, "victim-link"));

		await connector.uninstall(join(home, ".agents"));

		expect(existsSync(victim)).toBe(true);
		expect(readdirSync(plugin)).toEqual(["victim-link"]);
	});

	it("does not mutate an unowned profile during disconnect", async () => {
		const home = join(tmpRoot, "profile-home-unowned");
		const profile = join(home, ".hermes", "profiles", "unowned");
		mkdirSync(profile, { recursive: true });
		const config = "memory:\n  provider: signet\nother: keep\n";
		const env = "UNRELATED=keep\nSIGNET_AGENT_ID=preserve\n";
		writeFileSync(join(profile, "config.yaml"), config);
		writeFileSync(join(profile, ".env"), env);
		process.env.HOME = home;
		delete process.env.HERMES_HOME;
		const result = await new HermesAgentConnector({ profile: "unowned" }).uninstall(tmpRoot);
		expect(result.filesRemoved).toEqual([]);
		expect(readFileSync(join(profile, "config.yaml"), "utf8")).toBe(config);
		expect(readFileSync(join(profile, ".env"), "utf8")).toBe(env);
	});
});

describe("HermesAgentConnector.uninstall()", () => {
	it("removes the plugin directory and reports it in filesRemoved", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_REPO = hermesRepo;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		expect(connector.isInstalled()).toBe(true);

		const result = await connector.uninstall(tmpRoot);
		const repoPluginDir = join(hermesRepo, "plugins", "memory", "signet");
		const userPluginDir = join(process.env.HERMES_HOME, "plugins", "signet");
		expect(result.filesRemoved).toContain(repoPluginDir);
		expect(result.filesRemoved).toContain(userPluginDir);
		expect(connector.isInstalled()).toBe(false);
	});

	it("rejects an ambient user-plugin parent swap before removing a victim", async () => {
		const hermesHome = join(tmpRoot, "ambient-uninstall-home");
		const victim = join(tmpRoot, "ambient-uninstall-victim");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		forgetLedger();
		mkdirSync(join(victim, "signet"), { recursive: true });
		cpSync(join(hermesHome, "plugins", "signet", "signet.install.json"), join(victim, "signet", "signet.install.json"));
		rmSync(join(hermesHome, "plugins"), { recursive: true, force: true });
		symlinkSync(victim, join(hermesHome, "plugins"));

		await expect(connector.uninstall(tmpRoot)).rejects.toThrow(/symlinked|escapes validated root/);
		expect(existsSync(join(victim, "signet", "signet.install.json"))).toBe(true);
	});

	it("rejects a Hermes repo plugin parent swap before removing a victim", async () => {
		const hermesHome = join(tmpRoot, "repo-uninstall-home");
		const hermesRepo = join(tmpRoot, "repo-uninstall-hermes");
		const victim = join(tmpRoot, "repo-uninstall-victim");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		forgetLedger();
		mkdirSync(join(victim, "memory", "signet"), { recursive: true });
		cpSync(
			join(hermesRepo, "plugins", "memory", "signet", "signet.install.json"),
			join(victim, "memory", "signet", "signet.install.json"),
		);
		rmSync(join(hermesRepo, "plugins"), { recursive: true, force: true });
		symlinkSync(victim, join(hermesRepo, "plugins"));

		await expect(connector.uninstall(tmpRoot)).rejects.toThrow(/symlinked|escapes validated root/);
		expect(existsSync(join(victim, "memory", "signet", "signet.install.json"))).toBe(true);
	});

	it("does not remove a replacement directory after the target identity changes", async () => {
		const hermesHome = join(tmpRoot, "target-replacement-home");
		process.env.HERMES_HOME = hermesHome;
		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		forgetLedger();

		const target = join(hermesHome, "plugins", "signet");
		const moved = join(tmpRoot, "moved-target");
		const replacement = join(tmpRoot, "replacement-target");
		const sentinel = join(tmpRoot, "target-race-triggered");
		const ownedFile = join(target, "owned.txt");
		writeFileSync(ownedFile, "preserve after target moves");
		mkdirSync(replacement);
		const launcher = join(tmpRoot, "python-race-launcher.py");
		const python = resolveTestPythonPath();
		writeFileSync(
			launcher,
			[
				"#!/usr/bin/env python3",
				"import os, sys",
				`target = ${JSON.stringify(target)}`,
				`moved = ${JSON.stringify(moved)}`,
				`replacement = ${JSON.stringify(replacement)}`,
				`sentinel = ${JSON.stringify(sentinel)}`,
				"if len(sys.argv) > 6 and sys.argv[5] in ('verify', 'directory') and sys.argv[6] == 'signet' and not os.path.exists(sentinel):",
				"    os.rename(target, moved)",
				"    os.rename(replacement, target)",
				"    open(sentinel, 'w').close()",
				`os.execv(${JSON.stringify(python)}, [${JSON.stringify(python)}] + sys.argv[1:])`,
				"",
			].join("\n"),
		);
		chmodSync(launcher, 0o755);
		process.env.PYTHON = launcher;

		await expect(connector.uninstall(tmpRoot)).rejects.toThrow(/directory entry changed/);
		expect(existsSync(target)).toBe(true);
		expect(existsSync(moved)).toBe(true);
		expect(readFileSync(join(moved, "owned.txt"), "utf8")).toBe("preserve after target moves");
	});

	it("preserves nested contents when a plugin directory moves during recursive removal", async () => {
		const hermesHome = join(tmpRoot, "nested-target-replacement-home");
		process.env.HERMES_HOME = hermesHome;
		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		forgetLedger();

		const plugin = join(hermesHome, "plugins", "signet");
		const target = join(plugin, "__pycache__");
		const ownedFile = join(target, "owned.txt");
		const moved = join(tmpRoot, "moved-nested-target");
		const replacement = join(tmpRoot, "replacement-nested-target");
		const sentinel = join(tmpRoot, "nested-target-race-triggered");
		mkdirSync(target);
		writeFileSync(ownedFile, "preserve after nested target moves");
		mkdirSync(replacement);
		const launcher = join(tmpRoot, "python-nested-race-launcher.py");
		const python = resolveTestPythonPath();
		writeFileSync(
			launcher,
			[
				"#!/usr/bin/env python3",
				"import os, sys",
				`target = ${JSON.stringify(target)}`,
				`moved = ${JSON.stringify(moved)}`,
				`replacement = ${JSON.stringify(replacement)}`,
				`sentinel = ${JSON.stringify(sentinel)}`,
				"if len(sys.argv) > 6 and sys.argv[5] in ('verify', 'directory') and sys.argv[6] == '__pycache__' and not os.path.exists(sentinel):",
				"    os.rename(target, moved)",
				"    os.rename(replacement, target)",
				"    open(sentinel, 'w').close()",
				`os.execv(${JSON.stringify(python)}, [${JSON.stringify(python)}] + sys.argv[1:])`,
				"",
			].join("\n"),
		);
		chmodSync(launcher, 0o755);
		process.env.PYTHON = launcher;

		await expect(connector.uninstall(tmpRoot)).rejects.toThrow(/directory entry changed/);
		expect(existsSync(target)).toBe(true);
		expect(existsSync(moved)).toBe(true);
		expect(readFileSync(join(moved, "owned.txt"), "utf8")).toBe("preserve after nested target moves");
	});

	it("preserves child contents when an opened parent directory moves during removal", async () => {
		const hermesHome = join(tmpRoot, "nested-parent-replacement-home");
		process.env.HERMES_HOME = hermesHome;
		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		forgetLedger();

		const plugin = join(hermesHome, "plugins", "signet");
		const target = join(plugin, "__pycache__");
		const ownedFile = join(target, "owned.pyc");
		const moved = join(tmpRoot, "moved-open-parent");
		const replacement = join(tmpRoot, "replacement-open-parent");
		const sentinel = join(tmpRoot, "open-parent-race-triggered");
		mkdirSync(target);
		writeFileSync(ownedFile, "preserve after parent moves");
		mkdirSync(replacement);
		const launcher = join(tmpRoot, "python-open-parent-race-launcher.py");
		const python = resolveTestPythonPath();
		writeFileSync(
			launcher,
			[
				"#!/usr/bin/env python3",
				"import os, sys",
				`target = ${JSON.stringify(target)}`,
				`moved = ${JSON.stringify(moved)}`,
				`replacement = ${JSON.stringify(replacement)}`,
				`sentinel = ${JSON.stringify(sentinel)}`,
				"if len(sys.argv) > 6 and sys.argv[5] == 'file' and sys.argv[6] == 'owned.pyc' and not os.path.exists(sentinel):",
				"    os.rename(target, moved)",
				"    os.rename(replacement, target)",
				"    open(sentinel, 'w').close()",
				`os.execv(${JSON.stringify(python)}, [${JSON.stringify(python)}] + sys.argv[1:])`,
				"",
			].join("\n"),
		);
		chmodSync(launcher, 0o755);
		process.env.PYTHON = launcher;

		await expect(connector.uninstall(tmpRoot)).rejects.toThrow(/directory entry changed/);
		expect(existsSync(target)).toBe(true);
		expect(existsSync(moved)).toBe(true);
		expect(readFileSync(join(moved, "owned.pyc"), "utf8")).toBe("preserve after parent moves");
	});

	it("does not remove a replacement file after the target identity changes", async () => {
		const hermesHome = join(tmpRoot, "file-replacement-home");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  provider: honcho\n");
		process.env.HERMES_HOME = hermesHome;
		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		forgetLedger();

		const target = join(hermesHome, "signet.provider.backup.json");
		const moved = join(tmpRoot, "moved-backup.json");
		const replacement = join(tmpRoot, "replacement-backup.json");
		const sentinel = join(tmpRoot, "file-race-triggered");
		writeFileSync(replacement, "preserve this replacement");
		const launcher = join(tmpRoot, "python-file-race-launcher.py");
		const python = resolveTestPythonPath();
		writeFileSync(
			launcher,
			[
				"#!/usr/bin/env python3",
				"import os, sys",
				`target = ${JSON.stringify(target)}`,
				`moved = ${JSON.stringify(moved)}`,
				`replacement = ${JSON.stringify(replacement)}`,
				`sentinel = ${JSON.stringify(sentinel)}`,
				"if len(sys.argv) > 6 and sys.argv[5] == 'file' and sys.argv[6] == 'signet.provider.backup.json' and not os.path.exists(sentinel):",
				"    os.rename(target, moved)",
				"    os.rename(replacement, target)",
				"    open(sentinel, 'w').close()",
				`os.execv(${JSON.stringify(python)}, [${JSON.stringify(python)}] + sys.argv[1:])`,
				"",
			].join("\n"),
		);
		chmodSync(launcher, 0o755);
		process.env.PYTHON = launcher;

		await expect(connector.uninstall(tmpRoot)).rejects.toThrow(/directory entry changed/);
		expect(readFileSync(target, "utf8")).toBe("preserve this replacement");
		expect(existsSync(moved)).toBe(true);
	});

	it("does not mutate ambient config or env without an owned plugin", async () => {
		const hermesHome = join(tmpRoot, "unowned-ambient-home");
		const configPath = join(hermesHome, "config.yaml");
		const envPath = join(hermesHome, ".env");
		const config = "memory:\n  provider: signet\n";
		const env = "SIGNET_AGENT_ID=keep\n";
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(configPath, config);
		writeFileSync(envPath, env);
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().uninstall(tmpRoot);

		expect(result.filesRemoved).toEqual([]);
		expect(result.configsPatched).toEqual([]);
		expect(readFileSync(configPath, "utf8")).toBe(config);
		expect(readFileSync(envPath, "utf8")).toBe(env);
	});

	it("clears memory.provider only when it is signet", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  provider: signet\n  nudge_interval: 10\n");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		const result = await connector.uninstall(tmpRoot);

		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toContain("memory:\n  provider: ''\n");
	});

	it("clears dotted memory.provider only when it is signet", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory.provider: signet\n");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		const result = await connector.uninstall(tmpRoot);

		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe("memory.provider: ''\n");
	});

	it("restores a previous nested memory provider on uninstall", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  provider: honcho\n  nudge_interval: 10\n");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		const result = await connector.uninstall(tmpRoot);

		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(result.filesRemoved).toContain(join(hermesHome, "signet.provider.backup.json"));
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toContain(
			"memory:\n  provider: honcho\n  nudge_interval: 10\n",
		);
	});

	it("restores a previous dotted memory provider on uninstall", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "model: test\nmemory.provider: honcho\n");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		const result = await connector.uninstall(tmpRoot);

		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(result.filesRemoved).toContain(join(hermesHome, "signet.provider.backup.json"));
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe("model: test\nmemory.provider: honcho\n");
	});

	it("restores a removed nested provider when dotted signet is uninstalled", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(
			join(hermesHome, "config.yaml"),
			"model: test\nmemory:\n  provider: honcho\n  nudge_interval: 10\nmemory.provider: signet\n",
		);
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		const result = await connector.uninstall(tmpRoot);

		expect(result.configsPatched).toContain(join(hermesHome, "config.yaml"));
		expect(result.filesRemoved).toContain(join(hermesHome, "signet.provider.backup.json"));
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe(
			"model: test\nmemory:\n  provider: honcho\n  nudge_interval: 10\nmemory.provider: ''\n",
		);
	});

	it("does not clear another active memory provider", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  provider: honcho\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().uninstall(tmpRoot);

		expect(result.configsPatched ?? []).not.toContain(join(hermesHome, "config.yaml"));
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toContain("provider: honcho");
	});

	it("does not clear nested provider keys during uninstall", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		writeFileSync(join(hermesHome, "config.yaml"), "memory:\n  some_feature:\n    provider: signet\n");
		process.env.HERMES_HOME = hermesHome;

		const result = await new HermesAgentConnector().uninstall(tmpRoot);

		expect(result.configsPatched ?? []).not.toContain(join(hermesHome, "config.yaml"));
		expect(readFileSync(join(hermesHome, "config.yaml"), "utf-8")).toBe(
			"memory:\n  some_feature:\n    provider: signet\n",
		);
	});

	it("removes Signet env vars left by an install from before the ledger", async () => {
		const hermesHome = join(tmpRoot, ".hermes");
		mkdirSync(hermesHome, { recursive: true });
		const envPath = join(hermesHome, ".env");
		process.env.HERMES_HOME = hermesHome;

		const connector = new HermesAgentConnector();
		await connector.install(tmpRoot);
		forgetLedger();
		writeFileSync(
			envPath,
			[
				"KEEP_ME=1",
				"SIGNET_DAEMON_URL=http://localhost:3850",
				"SIGNET_TRUSTED_DAEMON_ORIGINS=https://daemon.example.test:8443",
				"SIGNET_AGENT_ID=dot",
				"SIGNET_AGENT_WORKSPACE=/tmp/dot",
				"SIGNET_TOKEN=secret-token",
				"",
			].join("\n"),
		);
		const result = await connector.uninstall(tmpRoot);

		expect(result.configsPatched).toContain(envPath);
		expect(readFileSync(envPath, "utf-8")).toBe("KEEP_ME=1\n");
	});
});

describe("HermesAgentConnector — AGENTS.md legacy block migration", () => {
	it("strips legacy SIGNET block from AGENTS.md and reports path in filesWritten", async () => {
		const agentsPath = join(tmpRoot, "AGENTS.md");
		writeFileSync(agentsPath, "before\n<!-- SIGNET:START -->\nmanaged block\n<!-- SIGNET:END -->\nafter\n", "utf-8");

		const result = await new HermesAgentConnector().install(tmpRoot);
		const { readFileSync } = await import("node:fs");
		expect(readFileSync(agentsPath, "utf-8")).toBe("before\nafter\n");
		expect(result.filesWritten).toContain(agentsPath);
	});
});

describe("HermesAgentConnector — native bundle (SIGNET_DIR) plugin resolution", () => {
	it("installs from a materialized embedded connector asset tree", async () => {
		const connectorAssetsDir = join(tmpRoot, "embedded-connectors");
		const pluginDir = join(connectorAssetsDir, "hermes-agent", "hermes-plugin");
		cpSync(join(import.meta.dir, "hermes-plugin"), pluginDir, { recursive: true });

		process.env.SIGNET_CONNECTOR_ASSETS_DIR = connectorAssetsDir;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		const isolatedRoot = mkdtempSync(join(import.meta.dir, "isolated-embedded-connector-"));
		const isolatedDistDir = join(isolatedRoot, "runtime", "cli", "dist");
		mkdirSync(isolatedDistDir, { recursive: true });
		for (const file of ["index.ts", "home.ts"]) cpSync(join(import.meta.dir, "src", file), join(isolatedDistDir, file));

		try {
			const isolatedModule = await import(
				`${pathToFileURL(join(isolatedDistDir, "index.ts")).href}?embedded=${Date.now()}`
			);
			const result = await new isolatedModule.HermesAgentConnector().install(tmpRoot);

			expect(result.success).toBe(true);
			expect(existsSync(join(process.env.HERMES_HOME, "plugins", "signet", "__init__.py"))).toBe(true);
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});

	it("returns structured doctor diagnostics when bundled assets are absent", async () => {
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		const isolatedRoot = mkdtempSync(join(import.meta.dir, "isolated-missing-connector-"));
		const isolatedDistDir = join(isolatedRoot, "runtime", "cli", "dist");
		mkdirSync(isolatedDistDir, { recursive: true });
		for (const file of ["index.ts", "home.ts"]) cpSync(join(import.meta.dir, "src", file), join(isolatedDistDir, file));

		try {
			const isolatedModule = await import(
				`${pathToFileURL(join(isolatedDistDir, "index.ts")).href}?missing=${Date.now()}`
			);
			const report = await isolatedModule.diagnoseHermesIntegration({
				hermesHome: process.env.HERMES_HOME,
				hermesRepo: null,
				daemonUrl: "http://127.0.0.1:1",
			});

			expect(report.ok).toBe(false);
			expect(report.checks).toContainEqual(
				expect.objectContaining({
					id: "plugin-source",
					ok: false,
					detail: expect.stringContaining("Cannot find hermes-plugin directory"),
				}),
			);
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});

	it("installs successfully when hermes-plugin is in SIGNET_DIR runtime connectors layout", async () => {
		const signetDir = join(tmpRoot, "signet-bundle");
		const hermesPluginSource = join(import.meta.dir, "hermes-plugin");
		const bundlePluginDir = join(signetDir, "runtime", "connectors", "hermes-agent", "hermes-plugin");
		cpSync(hermesPluginSource, bundlePluginDir, { recursive: true });

		process.env.SIGNET_DIR = signetDir;
		const hermesHome = join(tmpRoot, ".hermes");
		process.env.HERMES_HOME = hermesHome;
		delete process.env.HERMES_REPO;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(true);
		expect(result.filesWritten.length).toBeGreaterThan(0);
	});

	it("installs into both user and repo dirs when SIGNET_DIR is set and HERMES_REPO is present", async () => {
		const signetDir = join(tmpRoot, "signet-bundle");
		const hermesPluginSource = join(import.meta.dir, "hermes-plugin");
		const bundlePluginDir = join(signetDir, "runtime", "connectors", "hermes-agent", "hermes-plugin");
		cpSync(hermesPluginSource, bundlePluginDir, { recursive: true });

		const hermesRepo = join(tmpRoot, "hermes-agent");
		mkdirSync(join(hermesRepo, "plugins", "memory"), { recursive: true });
		process.env.SIGNET_DIR = signetDir;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		process.env.HERMES_REPO = hermesRepo;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(true);
		const repoPlugin = join(hermesRepo, "plugins", "memory", "signet", "__init__.py");
		expect(existsSync(repoPlugin)).toBe(true);
		const userPlugin = join(process.env.HERMES_HOME, "plugins", "signet", "__init__.py");
		expect(existsSync(userPlugin)).toBe(true);
	});

	it("prefers __dirname-relative paths over SIGNET_DIR when both exist", async () => {
		const signetDir = join(tmpRoot, "signet-bundle");
		const bundlePluginDir = join(signetDir, "runtime", "connectors", "hermes-agent", "hermes-plugin");
		mkdirSync(bundlePluginDir, { recursive: true });
		writeFileSync(join(bundlePluginDir, "__init__.py"), "# wrong plugin\n");
		writeFileSync(join(bundlePluginDir, "plugin.yaml"), "name: wrong\n");

		process.env.SIGNET_DIR = signetDir;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		delete process.env.HERMES_REPO;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(true);
		const installedInit = readFileSync(join(process.env.HERMES_HOME, "plugins", "signet", "__init__.py"), "utf-8");
		expect(installedInit).not.toContain("# wrong plugin");
	});

	it("resolves plugin from SIGNET_DIR and writes install marker", async () => {
		const signetDir = join(tmpRoot, "signet-bundle");
		const hermesPluginSource = join(import.meta.dir, "hermes-plugin");
		const bundlePluginDir = join(signetDir, "runtime", "connectors", "hermes-agent", "hermes-plugin");
		cpSync(hermesPluginSource, bundlePluginDir, { recursive: true });

		process.env.SIGNET_DIR = signetDir;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		delete process.env.HERMES_REPO;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(true);
		expect(result.filesWritten.some((f) => f.includes("signet.install.json"))).toBe(true);
	});

	it("requires SIGNET_DIR fallback when running from isolated built-connector layout", async () => {
		const signetDir = join(tmpRoot, "signet-bundle");
		const hermesPluginSource = join(import.meta.dir, "hermes-plugin");
		const bundlePluginDir = join(signetDir, "runtime", "connectors", "hermes-agent", "hermes-plugin");
		cpSync(hermesPluginSource, bundlePluginDir, { recursive: true });

		const isolatedRoot = mkdtempSync(join(import.meta.dir, "isolated-connector-"));
		const isolatedDistDir = join(isolatedRoot, "runtime", "cli", "dist");
		mkdirSync(isolatedDistDir, { recursive: true });
		for (const file of ["index.ts", "home.ts"]) cpSync(join(import.meta.dir, "src", file), join(isolatedDistDir, file));

		process.env.SIGNET_DIR = signetDir;
		process.env.HERMES_HOME = join(tmpRoot, ".hermes");
		delete process.env.HERMES_REPO;

		try {
			const isolatedModule = await import(pathToFileURL(join(isolatedDistDir, "index.ts")).href);
			const isolatedConnector = new isolatedModule.HermesAgentConnector();
			const result = await isolatedConnector.install(tmpRoot);

			expect(result.success).toBe(true);
			expect(existsSync(join(process.env.HERMES_HOME, "plugins", "signet", "__init__.py"))).toBe(true);
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});

	it("uses python3 for Hermes diagnostics when python is unavailable", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		const hermesHome = join(tmpRoot, ".hermes");
		const pythonBinDir = join(tmpRoot, "bin");
		const pythonPath = resolveTestPythonPath();

		mkdirSync(pythonBinDir, { recursive: true });
		writeTestPythonLauncher(pythonPath, join(pythonBinDir, "python3"));
		writeHermesMemoryFixture(hermesRepo);
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;
		process.env.PATH = pythonBinDir;
		delete process.env.PYTHON;

		await new HermesAgentConnector().install(tmpRoot);
		const report = await diagnoseHermesIntegration({
			hermesHome,
			hermesRepo: hermesRepo,
			daemonUrl: "http://127.0.0.1:1",
		});
		const checks = Object.fromEntries(report.checks.map((check) => [check.id, check]));

		expect(checks["tool-routing"]?.ok).toBe(true);
	}, 20_000);

	it("uses python when python3 is unavailable", async () => {
		const hermesRepo = join(tmpRoot, "hermes-agent");
		const hermesHome = join(tmpRoot, ".hermes");
		const pythonBinDir = join(tmpRoot, "bin");
		const pythonPath = resolveTestPythonPath();

		mkdirSync(pythonBinDir, { recursive: true });
		writeTestPythonLauncher(pythonPath, join(pythonBinDir, "python"));
		writeHermesMemoryFixture(hermesRepo);
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;
		process.env.PATH = pythonBinDir;
		delete process.env.PYTHON;

		await new HermesAgentConnector().install(tmpRoot);
		const report = await diagnoseHermesIntegration({
			hermesHome,
			hermesRepo: hermesRepo,
			daemonUrl: "http://127.0.0.1:1",
		});
		const checks = Object.fromEntries(report.checks.map((check) => [check.id, check]));

		expect(checks["tool-routing"]?.ok).toBe(true);
	}, 30_000);

	it("leaves Signet discoverable and active to Hermes without running hermes memory setup", async () => {
		const signetDir = join(tmpRoot, "signet-bundle");
		const bundlePluginDir = join(signetDir, "runtime", "connectors", "hermes-agent", "hermes-plugin");
		cpSync(join(import.meta.dir, "hermes-plugin"), bundlePluginDir, { recursive: true });

		const hermesRepo = join(tmpRoot, "hermes-agent");
		const hermesHome = join(tmpRoot, ".hermes");
		writeHermesMemoryFixture(hermesRepo);
		process.env.SIGNET_DIR = signetDir;
		process.env.HERMES_HOME = hermesHome;
		process.env.HERMES_REPO = hermesRepo;

		const result = await new HermesAgentConnector().install(tmpRoot);

		expect(result.success).toBe(true);
		expect(result.warnings.some((warning) => warning.includes("Hermes Signet provider installed"))).toBe(false);

		const probe = spawnSync(
			process.env.PYTHON?.trim() || resolveTestPythonPath(),
			[
				"-c",
				[
					"import json, os",
					"from pathlib import Path",
					"from plugins.memory import discover_memory_providers, load_memory_provider",
					"provider = load_memory_provider('signet')",
					"config = (Path(os.environ['HERMES_HOME']) / 'config.yaml').read_text()",
					"print(json.dumps({",
					"  'providers': [name for name, _, _ in discover_memory_providers()],",
					"  'providerName': provider.name if provider else None,",
					"  'tools': sorted(schema.get('name') for schema in provider.get_tool_schemas()),",
					"  'configured': 'provider: signet' in config or 'memory.provider: signet' in config,",
					"}))",
				].join("\n"),
			],
			{
				cwd: hermesRepo,
				env: { ...process.env, PYTHONPATH: hermesRepo },
				encoding: "utf-8",
				timeout: 5_000,
			},
		);

		expect(probe.status, probe.stderr).toBe(0);
		const parsed = JSON.parse(probe.stdout) as {
			readonly providers: readonly string[];
			readonly providerName: string | null;
			readonly tools: readonly string[];
			readonly configured: boolean;
		};
		expect(parsed.providers).toContain("signet");
		expect(parsed.providerName).toBe("signet");
		expect(parsed.configured).toBe(true);
		expect(parsed.tools).toEqual(
			expect.arrayContaining(["memory_search", "memory_store", "signet_session_search", "recall", "remember"]),
		);
	}, 20_000);

	it("exposes cross-agent messaging and board tools with auto-filled identity", () => {
		const fixture = join(tmpRoot, "python-coordination-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const script = [
			"import json",
			"import plugins.memory.signet as sig",
			"class FakeClient:",
			"    _agent_id = 'agent-a'",
			"    def __init__(self):",
			"        self.calls = []",
			"    def request_result(self, method, path, body=None, **kw):",
			"        self.calls.append([method, path, body])",
			"        if path.startswith('/api/board/threads/missing'):",
			"            return {'ok': False, 'status': 404, 'error': 'board thread not found: missing'}",
			"        if method == 'GET' and path.startswith('/api/board/threads/t1'):",
			"            return {'ok': True, 'data': {'posts': [{'id': 'p9'}], 'readThroughPostId': 'p9'}}",
			"        return {'ok': True, 'data': {'ok': True}}",
			"p = sig.SignetMemoryProvider()",
			"p._client = FakeClient()",
			"p._agent_id = 'agent-a'",
			"p._session_key = 'sess-1'",
			"def call(name, **args):",
			"    out = json.loads(p.handle_tool_call(name, args))",
			"    return out",
			"names = [s['name'] for s in p.get_tool_schemas()]",
			"r = {}",
			"r['names'] = names",
			"r['noTarget'] = call('agent_message_send', content='hi')",
			"r['twoTargets'] = call('agent_message_send', content='hi', to_agent_id='b', broadcast=True)",
			"call('agent_message_send', content='hi', to_session_key='s/2', type='question')",
			"call('agent_peers', include_self=True, limit=500)",
			"call('agent_message_inbox', unread_only=True, limit=99)",
			"call('agent_message_ack', message_id='m/1')",
			"call('board_post', thread_id='t 1', body='reply', reply_to_post_id='p1')",
			"call('board_post', topic='x', title='T', body='B', tags=['a'], from_message_id='m1')",
			"call('board_read', thread_id='t1')",
			"call('board_update', thread_id='t1', status='resolved', pinned=True)",
			"r['badUpdate'] = call('board_update', thread_id='t1')",
			"call('board_list', status='open')",
			"r['notFound'] = call('board_read', thread_id='missing')",
			"p._client.request_result = lambda *a, **k: {'ok': False, 'status': None, 'error': 'daemon unreachable: refused'}",
			"r['down'] = call('agent_peers')",
			"print(json.dumps(r))",
		].join("\n");
		const result = spawnSync(resolveTestPythonPath(), ["-c", script], {
			cwd: fixture,
			env: { ...process.env, PYTHONPATH: fixture },
			encoding: "utf-8",
			timeout: 5_000,
		});
		expect(result.status, result.stderr).toBe(0);
		const parsed = JSON.parse(result.stdout) as {
			names: string[];
			noTarget: { error: string };
			twoTargets: { error: string };
			badUpdate: { error: string };
			down: { error: string };
			notFound: { error: string };
		};
		expect(parsed.names).toEqual(
			expect.arrayContaining([
				"agent_peers",
				"agent_message_send",
				"agent_message_inbox",
				"agent_message_ack",
				"board_list",
				"board_read",
				"board_post",
				"board_update",
			]),
		);
		expect(parsed.noTarget.error).toContain("exactly one target");
		expect(parsed.twoTargets.error).toContain("exactly one target");
		expect(parsed.badUpdate.error).toContain("at least one");
		expect(parsed.down.error).toContain("daemon unreachable");
		expect(parsed.notFound.error).toContain("HTTP 404");
		expect(parsed.notFound.error).toContain("board thread not found");
	});

	it("routes cross-agent and board calls to the expected daemon paths and bodies", () => {
		const fixture = join(tmpRoot, "python-coordination-paths");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const script = [
			"import json",
			"import plugins.memory.signet as sig",
			"calls = []",
			"class FakeClient:",
			"    _agent_id = 'agent-a'",
			"    def request_result(self, method, path, body=None, **kw):",
			"        calls.append([method, path, body])",
			"        if method == 'GET' and path.startswith('/api/board/threads/t1'):",
			"            return {'ok': True, 'data': {'posts': [{'id': 'p9'}], 'readThroughPostId': 'p9'}}",
			"        return {'ok': True, 'data': {'ok': True}}",
			"p = sig.SignetMemoryProvider()",
			"p._client = FakeClient()",
			"p._agent_id = 'agent-a'",
			"p._session_key = 'sess-1'",
			"def call(name, **a):",
			"    p.handle_tool_call(name, a)",
			"call('agent_message_send', content='hi', to_session_key='s2', type='question', fromSessionKey='evil')",
			"call('agent_message_send', content='all', broadcast=True)",
			"call('agent_peers', include_self=True, limit=500)",
			"call('agent_message_inbox', unread_only=True, limit=99, offset=2)",
			"call('agent_message_ack', message_id='m/1')",
			"call('board_post', thread_id='t 1', body='reply', reply_to_post_id='p1')",
			"call('board_post', topic='x', title='T', body='B', tags=['a'], from_message_id='m1')",
			"call('board_read', thread_id='t1')",
			"call('board_update', thread_id='t1', status='resolved', pinned=True, tags=['z'])",
			"call('board_list', status='open', topic='x')",
			"call('board_post', topic='decisions', from_message_id='m9')",
			"p._agent_id = ''",
			"p._client._agent_id = ''",
			"call('agent_message_send', content='anon', to_agent_id='b')",
			"print(json.dumps(calls))",
		].join("\n");
		const result = spawnSync(resolveTestPythonPath(), ["-c", script], {
			cwd: fixture,
			env: { ...process.env, PYTHONPATH: fixture },
			encoding: "utf-8",
			timeout: 5_000,
		});
		expect(result.status, result.stderr).toBe(0);
		const calls = JSON.parse(result.stdout) as Array<[string, string, Record<string, unknown> | null]>;
		expect(calls[0]).toEqual([
			"POST",
			"/api/cross-agent/messages",
			{
				fromAgentId: "agent-a",
				fromSessionKey: "sess-1",
				broadcast: false,
				type: "question",
				content: "hi",
				toSessionKey: "s2",
			},
		]);
		expect(calls[1][2]).toMatchObject({ broadcast: true, type: "info", fromSessionKey: "sess-1" });
		expect(calls[2][1]).toBe(
			"/api/cross-agent/presence?agent_id=agent-a&session_key=sess-1&include_self=true&limit=50",
		);
		expect(calls[3][1]).toBe(
			"/api/cross-agent/messages?agent_id=agent-a&session_key=sess-1&limit=25&offset=2&unread_only=true",
		);
		expect(calls[4]).toEqual([
			"POST",
			"/api/cross-agent/messages/m%2F1/ack",
			{ agentId: "agent-a", sessionKey: "sess-1" },
		]);
		expect(calls[5]).toEqual([
			"POST",
			"/api/board/threads/t%201/posts",
			{ agentId: "agent-a", sessionKey: "sess-1", harness: "hermes-agent", body: "reply", replyToPostId: "p1" },
		]);
		expect(calls[6]).toEqual([
			"POST",
			"/api/board/threads",
			{
				agentId: "agent-a",
				sessionKey: "sess-1",
				harness: "hermes-agent",
				topic: "x",
				title: "T",
				body: "B",
				tags: ["a"],
				fromMessageId: "m1",
			},
		]);
		expect(calls[7][1]).toBe("/api/board/threads/t1?agent_id=agent-a");
		expect(calls[8]).toEqual(["POST", "/api/board/threads/t1/read", { agentId: "agent-a", throughPostId: "p9" }]);
		expect(calls[9]).toEqual([
			"PATCH",
			"/api/board/threads/t1",
			{ agentId: "agent-a", status: "resolved", pinned: true, tags: ["z"] },
		]);
		expect(calls[10][1]).toBe("/api/board/topics?agent_id=agent-a");
		expect(calls[11][1]).toBe("/api/board/threads?topic=x&status=open&agent_id=agent-a");
		expect(calls[12]).toEqual([
			"POST",
			"/api/board/threads",
			{ agentId: "agent-a", sessionKey: "sess-1", harness: "hermes-agent", topic: "decisions", fromMessageId: "m9" },
		]);
		expect(calls[13]?.[2]).not.toHaveProperty("fromAgentId");
		expect(calls[13]?.[2]).toMatchObject({ fromSessionKey: "sess-1", toAgentId: "b", content: "anon" });
	});

	it("delivers direct messages on tool results during a turn and by injection between turns", () => {
		const fixture = join(tmpRoot, "python-wake-fixture");
		cpSync(join(import.meta.dir, "hermes-plugin"), join(fixture, "plugins", "memory", "signet"), { recursive: true });
		mkdirSync(join(fixture, "agent"), { recursive: true });
		writeFileSync(join(fixture, "agent", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "__init__.py"), "");
		writeFileSync(join(fixture, "plugins", "memory", "__init__.py"), "");
		writeFileSync(join(fixture, "agent", "memory_provider.py"), "class MemoryProvider:\n    pass\n");

		const result = spawnSync(
			resolveTestPythonPath(),
			[
				"-c",
				[
					"import threading, time",
					"import plugins.memory.signet as sig",
					"sig._WAKE_MIN_LOOP_SECS = 0.01",
					"sig._WAKE_DEFAULT_RETRY_SECS = 0.01",
					"sig._WAKE_RATE_LIMITED_RECHECK_SECS = 0.01",
					"sig._WAKE_UNAVAILABLE_RECHECK_SECS = 0.01",
					"def wake(text, *ids): return {'wake': True, 'inject': text, 'messageIds': list(ids)}",
					"idle = {'wake': False, 'reason': 'timeout'}",
					"end = {'wake': False, 'reason': 'superseded'}",
					"class Client:",
					"    def __init__(self, *script): self.script = list(script); self.calls = []; self.released = []",
					"    def wake(self, key, **kw):",
					"        self.calls.append([key, kw])",
					"        step = self.script.pop(0) if self.script else end",
					"        return step() if callable(step) else step",
					"    def release_wake(self, key, ids): self.released.append([key, ids]); return {'released': len(ids)}",
					"def run(client, mailbox, **kw):",
					"    waiter = sig._WakeWaiter(client, mailbox, 'sess', '/p', **kw)",
					"    waiter.start(); waiter.join(5)",
					"    assert not waiter._thread.is_alive()",
					"    return waiter",
					"injected = []",
					"accept = lambda text: injected.append(text) or True",
					"answers = [False, True]",
					"def second_time(text): injected.append(text); return answers.pop(0) if answers else True",
					"limited = {'wake': False, 'reason': 'rate_limited', 'retryAfterMs': 3600000}",
					"client = Client(wake('hello', 'm1'), idle, None, limited, {'wake': False, 'reason': 'closed', 'retryAfterMs': 10}, wake('again', 'm2'))",
					"run(client, sig._PeerMailbox(second_time))",
					"assert injected == ['hello', 'hello', 'again'], injected",
					"assert len(client.calls) == 7 and client.released == [], client.calls",
					"assert client.calls[0][1]['busy'] is False and client.calls[0][1]['persistent'] is True, client.calls[0]",
					"renamed = []",
					"client = Client(None, idle)",
					"run(client, sig._PeerMailbox(accept), continues='old', on_continued=lambda: renamed.append(1))",
					"assert [c[1].get('continues') for c in client.calls] == ['old', 'old', None] and renamed == [1], client.calls",
					"quiet = Client()",
					"checks = []",
					"def gate():",
					"    checks.append(1)",
					"    if len(checks) >= 3: gated._stop.set()",
					"    return False",
					"gated = sig._WakeWaiter(quiet, sig._PeerMailbox(accept), 'g', '', gate)",
					"gated.start(); gated.join(5)",
					"assert quiet.calls == [] and len(checks) >= 3",
					"late = Client(lambda: (late_waiter.stop(), wake('late', 'l1'))[1])",
					"injected.clear()",
					"late_waiter = sig._WakeWaiter(late, sig._PeerMailbox(accept), 's', '')",
					"late_waiter.start(); late_waiter.join(5)",
					"assert late.released == [['s', ['l1']]] and injected == [], (late.released, injected)",
					"hooks = {}",
					"class Mgr:",
					"    _cli_ref = None; has_tui_message_injector = False; has_gateway_message_injector = True",
					"class PCtx:",
					"    def __init__(self, allowed): self._manager = Mgr(); self.allowed = allowed",
					"    def _gateway_injection_allowed(self): return self.allowed",
					"    def inject_message(self, content, role='user', *, session_key=None, origin=None):",
					"        injected.append([content, session_key]); return True",
					"assert sig._injection_available(PCtx(False)) is False",
					"assert sig._injection_available(PCtx(True)) is True",
					"class Ctx:",
					"    def __init__(self, inner): self.inner = inner",
					"    def _plugin_context(self): return self.inner",
					"    def register_hook(self, name, callback): hooks[name] = callback",
					"    def register_memory_provider(self, provider): self.provider = provider",
					"ctx = Ctx(PCtx(True)); sig.register(ctx); p = ctx.provider",
					"class OldCtx:",
					"    def register_memory_provider(self, provider): self.provider = provider",
					"old = OldCtx(); sig.register(old)",
					"old.provider._client = Client(); old.provider._receives_messages = True; old.provider._session_key = 'x'",
					"old.provider._start_wake_waiter(); assert old.provider._wake_waiter is None",
					"p._client = Client(); p._host_session_key = 'route'",
					"p._begin_session('sub'); assert 'sub' not in sig._mailboxes_by_session",
					"p._receives_messages = True; p._begin_session('main')",
					"def batch(text, *ids, key='main'): return sig._PeerBatch(key, ids, text)",
					"def tool(result, turn='t1', call='c1', **kw): return hooks['transform_tool_result'](result=result, turn_id=turn, tool_call_id=call, status=kw.get('status', 'ok'))",
					"start = lambda turn, prompt, session='main': hooks['pre_llm_call'](session_id=session, turn_id=turn, user_message=prompt, conversation_history=[])",
					"finish = lambda turn, history: (hooks['post_llm_call'](turn_id=turn, conversation_history=history), hooks['on_session_end'](turn_id=turn))",
					"box = p._mailbox; injected.clear()",
					"start('t1', 'work')",
					"box.receive(batch('msg one', 'one'))",
					"assert injected == [] and box.busy",
					"assert tool('x', turn='child') is None",
					"assert tool('{}', call='') is None and tool('{}', call='c1#0') is None and tool('bad', status='error') is None",
					"assert tool({'image': 1}) is None and tool('y' * 40000) is None",
					"assert tool('done') == 'done\\n\\nmsg one'",
					"assert tool('next') is None",
					"finish('t1', [{'role': 'tool', 'content': 'done\\n\\nMessage ID: one'}])",
					"assert injected == [], injected",
					"start('t2', 'work'); box.receive(batch('msg two', 'two')); assert tool('done', turn='t2')",
					"finish('t2', [{'role': 'tool', 'content': 'done, cut short'}])",
					"assert injected == [['msg two', 'route']], injected",
					"injected.clear()",
					"start('t3', 'something else ran first')",
					"assert tool('done', turn='t3') == 'done\\n\\nmsg two'",
					"box.receive(batch('msg three', 'three'))",
					"p._begin_session('renamed')",
					"assert tool('after rename', turn='t3') == 'after rename\\n\\nmsg three'",
					"box.receive(batch('msg four', 'four'))",
					"hooks['on_session_end'](turn_id='t3')",
					"assert injected == [['msg four', 'route']] and not box.busy, injected",
					"start('t4', 'Message ID: four', session='renamed'); assert tool('done', turn='t4') is None",
					"box.receive(batch('msg five', 'five', key='renamed'))",
					"box.discard_shown('Message ID: five'); assert tool('done', turn='t4') is None",
					"box.receive(batch('msg six', 'six', key='renamed'))",
					"p._stop_wake_waiter(); p._unbind_mailbox(); p._return_messages()",
					"assert p._client.released == [['renamed', ['six']]] and 'renamed' not in sig._mailboxes_by_session",
					"p._client = Client(idle); p._begin_session('c1')",
					"p.on_session_switch('c2', parent_session_id='c1', reason='compression'); p._wake_waiter.join(5)",
					"assert [c[0] for c in p._client.calls] == ['c2', 'c2'], p._client.calls",
					"assert [c[1].get('continues') for c in p._client.calls] == ['c1', None] and p._continues_session == ''",
					"done = threading.Event()",
					"class Blocking:",
					"    def wake(self, key, on_connection=None, **kw):",
					"        class Conn:",
					"            def close(self_inner): done.set()",
					"        on_connection(Conn()); done.wait(5)",
					"blocked = sig._WakeWaiter(Blocking(), sig._PeerMailbox(accept), 's', '')",
					"blocked.start(); blocked.stop(); blocked.join(5)",
					"assert not blocked._thread.is_alive()",
					"print('ok')",
				].join("\n"),
			],
			{ env: { ...process.env, PYTHONPATH: fixture }, encoding: "utf-8", timeout: 20_000 },
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toContain("ok");
	});
});
