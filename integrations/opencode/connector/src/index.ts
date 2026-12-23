import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
	BaseConnector,
	type InstallResult,
	type UninstallResult,
	atomicWriteText,
	buildSignetRuntimeEnv,
	isJsonObject,
	isSignetGeneratedFile,
	projectIdentity,
	removeGeneratedIdentity,
	resolveRemoteDaemonUrl,
	resolveSignetMcpCommand,
	resolveHarnessMcpCommand,
	readMcpLauncher,
} from "@signet/connector-base";
import { parseLenientJsonObject } from "@signet/connector-base/lenient-json";
import {
	OPENCODE_PIPELINE_AGENT,
	OPENCODE_PIPELINE_SYSTEM_PROMPT,
	expandHome,
	hasValidIdentity,
	loadIdentityMode,
} from "@signet/core";
import { applyEdits, modify } from "jsonc-parser/lib/esm/main.js";
import { PLUGIN_BUNDLE } from "./plugin-bundle.js";

type JsonObject = Record<string, unknown>;
type Save = (path: string, text: string) => void;

const API_KEY_FILE_NAME = ".signet-api-key";

function buildPluginBundle(): string {
	const env = buildSignetRuntimeEnv({ apiKey: null });
	const assignments = Object.entries(env).map(
		([key, value]) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(value)};`,
	);

	if (assignments.length === 0) return PLUGIN_BUNDLE;
	return `${assignments.join("\n")}\n${PLUGIN_BUNDLE}`;
}

function formattingOptions(source: string): { insertSpaces: boolean; tabSize: number; eol: string } {
	const indent = source.match(/(?:^|\r?\n)([\t ]+)"/)?.[1];
	return {
		insertSpaces: !indent?.includes("\t"),
		tabSize: indent && !indent.includes("\t") ? indent.length : 2,
		eol: source.includes("\r\n") ? "\r\n" : "\n",
	};
}

function writeConfigValue(save: Save, configPath: string, path: readonly (string | number)[], value: unknown): void {
	const raw = readFileSync(configPath, "utf-8");
	const hasBom = raw.startsWith("\uFEFF");
	const source = hasBom ? raw.slice(1) : raw;
	const edits = modify(source, [...path], value, { formattingOptions: formattingOptions(source) });
	if (edits.length === 0) return;
	const updated = applyEdits(source, edits);
	save(configPath, hasBom ? `\uFEFF${updated}` : updated);
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CONFIG_HOME?.trim();
	return join(
		xdg ? resolve(expandHome(xdg)) : join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".config"),
		"opencode",
	);
}

function configuredDaemonUrl(): string | undefined {
	return resolveRemoteDaemonUrl() ?? undefined;
}
export class OpenCodeConnector extends BaseConnector {
	readonly name = "OpenCode";
	readonly harnessId = "opencode";

	installHome(): string {
		return this.getOpenCodePath();
	}

	getIconAsset(): string {
		return "opencode.svg";
	}

	protected getOpenCodePath(): string {
		return resolveHome();
	}

	identityTarget(): string {
		return join(this.getOpenCodePath(), "AGENTS.md");
	}

	getConfigPath(): string {
		const opencodePath = this.getOpenCodePath();
		for (const candidate of this.getConfigCandidates(opencodePath)) {
			if (existsSync(candidate)) {
				return candidate;
			}
		}
		return join(opencodePath, "opencode.jsonc");
	}
	getConfigPaths(): readonly string[] {
		const path = this.getOpenCodePath();
		return [...this.getConfigCandidates(path), this.getPluginsPath(path)];
	}

	private getPluginsPath(opencodePath: string): string {
		return join(opencodePath, "plugins");
	}

	private getPluginFilePath(opencodePath: string): string {
		return join(this.getPluginsPath(opencodePath), "signet.mjs");
	}

	private getApiKeyFilePath(opencodePath: string): string {
		return join(this.getPluginsPath(opencodePath), API_KEY_FILE_NAME);
	}

	private getPluginConfigEntry(opencodePath: string): string {
		return `./${relative(opencodePath, this.getPluginFilePath(opencodePath)).replaceAll("\\", "/")}`;
	}
	async install(basePath: string): Promise<InstallResult> {
		resolveSignetMcpCommand();

		const filesWritten: string[] = [];
		const expandedBasePath = expandHome(basePath || join(homedir(), ".agents"));
		const daemonUrl = configuredDaemonUrl();
		const identityAvailable = hasValidIdentity(expandedBasePath);
		const identityMode = identityAvailable ? loadIdentityMode(expandedBasePath) : undefined;

		if (!identityAvailable && !daemonUrl) {
			return {
				success: false,
				message: `No valid Signet identity found at ${expandedBasePath}`,
				filesWritten,
			};
		}

		const opencodePath = this.getOpenCodePath();
		this.validateConfigCandidates(opencodePath);
		const ledger = this.ledger(expandedBasePath);
		const save: Save = (path, text) => {
			ledger.write(path, text);
		};
		const warnings: string[] = [];

		if (identityAvailable) {
			const strippedAgentsPath = this.stripLegacySignetBlock(expandedBasePath);
			if (strippedAgentsPath !== null) {
				filesWritten.push(strippedAgentsPath);
			}
		}

		this.migrateFromLegacy(opencodePath, save);
		ledger.remove(join(opencodePath, "memory.mjs"));
		ledger.remove(this.getApiKeyFilePath(opencodePath));
		const pluginFilePath = this.getPluginFilePath(opencodePath);
		ledger.write(pluginFilePath, buildPluginBundle(), {
			signet: ["SIGNET_DAEMON_URL"],
		});
		filesWritten.push(pluginFilePath);
		this.ensureConfigFile(opencodePath, save);
		this.registerPlugin(opencodePath, save);
		const target = this.identityTarget();
		if (identityMode === "managed") {
			const projection = projectIdentity(ledger, expandedBasePath, target);
			if (projection === "written" || projection === "unchanged") filesWritten.push(target);
			if (projection === "user-owned") warnings.push(`Left ${target} unchanged: Signet did not generate it`);
		} else {
			removeGeneratedIdentity(ledger, target);
		}
		this.registerMcpServer(opencodePath, save);
		this.registerPipelineAgent(opencodePath, save);
		if (identityAvailable) warnings.push(...this.linkWorkspaceSkills(ledger, expandedBasePath, opencodePath));

		return {
			success: true,
			message: "OpenCode integration installed successfully",
			warnings,
			filesWritten,
		};
	}
	protected async removeSignatures(): Promise<UninstallResult> {
		const opencodePath = this.getOpenCodePath();
		const filesRemoved: string[] = [];

		const plugin = this.isInstalled() ? [this.getPluginFilePath(opencodePath)] : [];
		for (const path of [...plugin, this.getApiKeyFilePath(opencodePath)]) {
			if (!existsSync(path)) continue;
			rmSync(path);
			filesRemoved.push(path);
		}

		const agentsMdPath = this.identityTarget();
		if (existsSync(agentsMdPath) && isSignetGeneratedFile(readFileSync(agentsMdPath, "utf-8"))) {
			rmSync(agentsMdPath);
			filesRemoved.push(agentsMdPath);
		}

		const save: Save = (path, text) => atomicWriteText(path, text);
		this.migrateFromLegacy(opencodePath, save);
		const legacy = join(opencodePath, "memory.mjs");
		if (existsSync(legacy)) rmSync(legacy);
		this.removePlugin(opencodePath, save);
		this.removeMcpServer(opencodePath, save);
		this.removePipelineAgent(opencodePath, save);
		filesRemoved.push(...this.unlinkWorkspaceSkills(opencodePath));

		return { filesRemoved };
	}
	isInstalled(): boolean {
		const plugin = this.getPluginFilePath(this.getOpenCodePath());
		return existsSync(plugin) && readFileSync(plugin, "utf-8").includes("SIGNET_DAEMON_URL");
	}
	static isHarnessInstalled(): boolean {
		const opencodePath = resolveHome();
		const candidates = [
			join(opencodePath, "opencode.json"),
			join(opencodePath, "opencode.jsonc"),
			join(opencodePath, "config.json"),
		];

		for (const candidate of candidates) {
			if (existsSync(candidate)) {
				return true;
			}
		}

		return false;
	}
	private migrateFromLegacy(opencodePath: string, save: Save): void {
		for (const configPath of this.getConfigCandidates(opencodePath)) {
			if (!existsSync(configPath)) continue;
			const config = this.readConfigForCleanup(configPath);
			if (!config) continue;
			for (const key of ["plugin", "plugins"] as const) {
				const entries = Array.isArray(config[key]) ? config[key] : [];
				this.removeArrayEntries(save, configPath, key, entries, (entry) => this.isLegacyPluginEntry(entry));
			}
		}
	}

	private readConfig(configPath: string): JsonObject {
		try {
			return parseLenientJsonObject(readFileSync(configPath, "utf-8"), { label: "OpenCode config" });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Cannot update OpenCode config ${configPath}: ${message}`);
		}
	}

	private validateConfigCandidates(opencodePath: string): void {
		for (const configPath of this.getConfigCandidates(opencodePath)) {
			if (existsSync(configPath)) this.readConfig(configPath);
		}
	}

	private readConfigForCleanup(configPath: string): JsonObject | undefined {
		try {
			return this.readConfig(configPath);
		} catch (error) {
			console.warn(`[signet] Warning: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}

	private isLegacyPluginEntry(entry: unknown): boolean {
		if (typeof entry !== "string") return false;
		const trimmed = entry.trim();
		return trimmed === "./memory.mjs" || trimmed === "memory.mjs" || trimmed.endsWith("/memory.mjs");
	}

	private pluginSpecifier(entry: unknown): string | undefined {
		if (typeof entry === "string") return entry;
		if (Array.isArray(entry) && typeof entry[0] === "string") return entry[0];
		return undefined;
	}

	private removeArrayEntries(
		save: Save,
		configPath: string,
		key: string,
		entries: readonly unknown[],
		shouldRemove: (entry: unknown) => boolean,
	): void {
		for (let index = entries.length - 1; index >= 0; index--) {
			if (shouldRemove(entries[index])) writeConfigValue(save, configPath, [key, index], undefined);
		}
	}

	private registerPlugin(opencodePath: string, save: Save): void {
		const pluginEntry = this.getPluginConfigEntry(opencodePath);
		this.removePlugin(opencodePath, save);
		const configPath = this.getConfigPath();
		const config = this.readConfig(configPath);
		const entries = Array.isArray(config.plugin) ? config.plugin : [];
		if (Array.isArray(config.plugin)) {
			writeConfigValue(save, configPath, ["plugin", entries.length], pluginEntry);
		} else {
			writeConfigValue(save, configPath, ["plugin"], [pluginEntry]);
		}
	}

	private removePlugin(opencodePath: string, save: Save): void {
		const pluginEntry = this.getPluginConfigEntry(opencodePath);
		for (const configPath of this.getConfigCandidates(opencodePath)) {
			if (!existsSync(configPath)) continue;
			const config = this.readConfigForCleanup(configPath);
			if (!config) continue;
			const entries = Array.isArray(config.plugin) ? config.plugin : [];
			this.removeArrayEntries(
				save,
				configPath,
				"plugin",
				entries,
				(entry) => this.pluginSpecifier(entry) === pluginEntry,
			);
		}
	}

	private registerMcpServer(opencodePath: string, save: Save): void {
		const configPath = this.getConfigPath();
		const config = this.readConfig(configPath);
		const servers = isJsonObject(config.mcp) ? config.mcp : {};
		const entry = isJsonObject(servers.signet) ? servers.signet : {};
		const command = Array.isArray(entry.command) ? entry.command : [];
		const existing = readMcpLauncher({ command: command[0], args: command.slice(1), env: entry.environment });
		const resolvedMcp = resolveHarnessMcpCommand("opencode", existing);
		this.removeMcpServer(opencodePath, save);

		const mcpCommand = [resolvedMcp.command, ...resolvedMcp.args];
		const environment: Record<string, string> = { ...buildSignetRuntimeEnv({ apiKey: null }), ...resolvedMcp.env };

		writeConfigValue(save, configPath, ["mcp", "signet"], {
			type: "local",
			command: mcpCommand,
			...(Object.keys(environment).length > 0 ? { environment } : {}),
			enabled: true,
		});
	}

	private removeMcpServer(opencodePath: string, save: Save): void {
		for (const configPath of this.getConfigCandidates(opencodePath)) {
			if (!existsSync(configPath)) continue;
			const config = this.readConfigForCleanup(configPath);
			if (!config || !isJsonObject(config.mcp) || !("signet" in config.mcp)) continue;
			if (Object.keys(config.mcp).length === 1) {
				writeConfigValue(save, configPath, ["mcp"], undefined);
			} else {
				writeConfigValue(save, configPath, ["mcp", "signet"], undefined);
			}
		}
	}

	private static readonly PIPELINE_AGENT_CONFIG: JsonObject = {
		prompt: OPENCODE_PIPELINE_SYSTEM_PROMPT,
		permission: { "*": "deny" },
		hidden: true,
		steps: 1,
		mode: "all",
	};

	private registerPipelineAgent(opencodePath: string, save: Save): void {
		this.removePipelineAgent(opencodePath, save);
		const configPath = this.getConfigPath();
		this.readConfig(configPath);
		writeConfigValue(save, configPath, ["agent", OPENCODE_PIPELINE_AGENT], {
			...OpenCodeConnector.PIPELINE_AGENT_CONFIG,
		});
	}

	private removePipelineAgent(opencodePath: string, save: Save): void {
		for (const configPath of this.getConfigCandidates(opencodePath)) {
			if (!existsSync(configPath)) continue;
			const config = this.readConfigForCleanup(configPath);
			if (!config || !isJsonObject(config.agent) || !(OPENCODE_PIPELINE_AGENT in config.agent)) continue;
			if (Object.keys(config.agent).length === 1) {
				writeConfigValue(save, configPath, ["agent"], undefined);
			} else {
				writeConfigValue(save, configPath, ["agent", OPENCODE_PIPELINE_AGENT], undefined);
			}
		}
	}

	private ensureConfigFile(opencodePath: string, save: Save): void {
		for (const candidate of this.getConfigCandidates(opencodePath)) {
			if (existsSync(candidate)) return;
		}
		save(join(opencodePath, "opencode.jsonc"), "{}\n");
	}

	private getConfigCandidates(opencodePath: string): string[] {
		return [
			join(opencodePath, "opencode.jsonc"),
			join(opencodePath, "opencode.json"),
			join(opencodePath, "config.json"),
		];
	}
}

export const opencodeConnector = new OpenCodeConnector();
export default OpenCodeConnector;
