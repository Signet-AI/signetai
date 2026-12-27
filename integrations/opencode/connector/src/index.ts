import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
	BaseConnector,
	type InstallResult,
	type UninstallResult,
	atomicWriteText,
	type CleanConfig,
	capture,
	isSignetMcpServer,
	buildSignetRuntimeEnv,
	isJsonObject,
	projectIdentity,
	removeFile,
	removeGeneratedFile,
	resolveRemoteDaemonUrl,
	resolveSignetMcpCommand,
	resolveHarnessMcpCommand,
	readMcpLauncher,
} from "@signet/connector-base";
import { parseLenientJsonObject } from "@signet/connector-base/lenient-json";
import {
	OPENCODE_PIPELINE_AGENT,
	OPENCODE_PIPELINE_SYSTEM_PROMPT,
	attempt,
	expandHome,
	hasValidIdentity,
	loadIdentityMode,
	resolveWorkspacePath,
} from "@signet/core";
import { applyEdits, modify } from "jsonc-parser/lib/esm/main.js";
import { isDeepStrictEqual } from "node:util";
import { PLUGIN_BUNDLE } from "./plugin-bundle.js";

type JsonObject = Record<string, unknown>;
type Save = (path: string, text: string) => void;

const API_KEY_FILE_NAME = ".signet-api-key";
const LEGACY_PLUGIN = "memory.mjs";

function contains(path: string, ...markers: readonly string[]): boolean {
	if (!existsSync(path)) return false;
	const content = readFileSync(path, "utf-8");
	return markers.every((marker) => content.includes(marker));
}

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

function setValue(raw: string, path: readonly (string | number)[], value: unknown): string {
	const hasBom = raw.startsWith("\uFEFF");
	const source = hasBom ? raw.slice(1) : raw;
	const edits = modify(source, [...path], value, { formattingOptions: formattingOptions(source) });
	if (edits.length === 0) return raw;
	const updated = applyEdits(source, edits);
	return hasBom ? `\uFEFF${updated}` : updated;
}

function writeConfigValue(save: Save, configPath: string, path: readonly (string | number)[], value: unknown): void {
	const raw = readFileSync(configPath, "utf-8");
	const updated = setValue(raw, path, value);
	if (updated !== raw) save(configPath, updated);
}

function parseConfig(text: string): JsonObject | undefined {
	return attempt(() => parseLenientJsonObject(text, { label: "OpenCode config" }));
}

function withoutPlugins(text: string, key: string, owned: (specifier: unknown) => boolean): string {
	const entries = parseConfig(text)?.[key];
	if (!Array.isArray(entries)) return text;
	return entries.reduceRight<string>(
		(cleaned, entry, index) =>
			owned(Array.isArray(entry) ? entry[0] : entry) ? setValue(cleaned, [key, index], undefined) : cleaned,
		text,
	);
}

function withoutKey(
	text: string,
	original: string,
	group: string,
	key: string,
	owned: (value: unknown) => boolean,
): string {
	const values = parseConfig(text)?.[group];
	if (!isJsonObject(values) || !(key in values) || !owned(values[key])) return text;
	const before = parseConfig(original)?.[group];
	const mine = isJsonObject(before) ? before[key] : undefined;
	if (mine !== undefined && !owned(mine)) return setValue(text, [group, key], mine);
	return setValue(text, Object.keys(values).length === 1 ? [group] : [group, key], undefined);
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
		const expandedBasePath = expandHome(basePath || resolveWorkspacePath().path);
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
		const existingMcp = this.readMcp();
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

		const pluginFilePath = this.getPluginFilePath(opencodePath);
		ledger.write(pluginFilePath, buildPluginBundle());
		filesWritten.push(pluginFilePath);
		this.ensureConfigFile(opencodePath, save);
		this.unregister(save);
		this.registerPlugin(opencodePath, save);
		const target = this.identityTarget();
		if (identityMode === "managed") {
			const projection = projectIdentity(ledger, expandedBasePath, target);
			if (projection === "written" || projection === "unchanged") filesWritten.push(target);
			if (projection === "user-owned") warnings.push(`Left ${target} unchanged: Signet did not generate it`);
		} else {
			ledger.remove(target);
		}
		this.registerMcpServer(existingMcp, save);
		this.registerPipelineAgent(save);
		if (identityAvailable) warnings.push(...this.linkWorkspaceSkills(ledger, expandedBasePath, opencodePath));

		return {
			success: true,
			message: "OpenCode integration installed successfully",
			warnings,
			filesWritten,
		};
	}
	protected configCleaners(): Readonly<Record<string, CleanConfig>> {
		const pluginEntry = this.getPluginConfigEntry(this.getOpenCodePath());
		const plugin = this.getPluginFilePath(this.getOpenCodePath());
		const foreign = !this.openLedger().exists && existsSync(plugin) && !this.isInstalled();
		const clean = (text: string, original?: string): string | null => {
			if (!parseConfig(text)) return null;
			const before = parseConfig(original ?? "")?.plugin;
			const mine = original === undefined || foreign || (Array.isArray(before) && before.includes(pluginEntry));
			const plugins = withoutPlugins(text, "plugin", (specifier) => specifier === pluginEntry && !mine);
			const mcp = withoutKey(plugins, original ?? "", "mcp", "signet", isSignetMcpServer);
			return withoutKey(mcp, original ?? "", "agent", OPENCODE_PIPELINE_AGENT, (agent) =>
				isDeepStrictEqual(agent, OpenCodeConnector.PIPELINE_AGENT_CONFIG),
			);
		};
		return Object.fromEntries(this.getConfigCandidates(this.getOpenCodePath()).map((path) => [path, clean]));
	}
	protected removeSignatures(): UninstallResult {
		const opencodePath = this.getOpenCodePath();
		const filesRemoved: string[] = [];
		const legacy = join(opencodePath, LEGACY_PLUGIN);
		if (contains(legacy, "Auto-generated by @signet/connector-opencode")) {
			this.unregisterLegacy(opencodePath, legacy);
			removeFile(legacy);
			filesRemoved.push(legacy);
		}
		const configsPatched = this.cleanConfigs();
		const plugin = this.getPluginFilePath(opencodePath);
		const apiKey = this.getApiKeyFilePath(opencodePath);
		for (const [path, owned] of [
			[plugin, this.isInstalled()],
			[apiKey, contains(apiKey, "sig_sk_")],
		] as const) {
			if (!owned) continue;
			removeFile(path);
			filesRemoved.push(path);
		}
		if (removeGeneratedFile(this.identityTarget())) filesRemoved.push(this.identityTarget());
		filesRemoved.push(...this.unlinkWorkspaceSkills(opencodePath));

		return { filesRemoved, configsPatched };
	}
	isInstalled(): boolean {
		return contains(this.getPluginFilePath(this.getOpenCodePath()), "SIGNET_DAEMON_URL", "x-signet-runtime-path");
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
	private unregisterLegacy(opencodePath: string, legacy: string): void {
		const owned = (specifier: unknown): boolean =>
			specifier === LEGACY_PLUGIN || (typeof specifier === "string" && resolve(opencodePath, specifier) === legacy);
		for (const path of this.getConfigCandidates(opencodePath).filter((candidate) => existsSync(candidate))) {
			const text = readFileSync(path, "utf-8");
			const cleaned = withoutPlugins(withoutPlugins(text, "plugin", owned), "plugins", owned);
			if (cleaned === text) continue;
			capture(path);
			atomicWriteText(path, cleaned);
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

	private unregister(save: Save): void {
		for (const [path, clean] of Object.entries(this.configCleaners())) {
			if (!existsSync(path)) continue;
			const text = readFileSync(path, "utf-8");
			const cleaned = clean(text, "");
			if (cleaned !== null && cleaned !== text) save(path, cleaned);
		}
	}

	private registerPlugin(opencodePath: string, save: Save): void {
		const pluginEntry = this.getPluginConfigEntry(opencodePath);
		const configPath = this.getConfigPath();
		const config = this.readConfig(configPath);
		const entries = Array.isArray(config.plugin) ? config.plugin : [];
		if (Array.isArray(config.plugin)) {
			writeConfigValue(save, configPath, ["plugin", entries.length], pluginEntry);
		} else {
			writeConfigValue(save, configPath, ["plugin"], [pluginEntry]);
		}
	}

	private readMcp(): ReturnType<typeof readMcpLauncher> {
		if (!existsSync(this.getConfigPath())) return undefined;
		const config = this.readConfig(this.getConfigPath());
		const servers = isJsonObject(config.mcp) ? config.mcp : {};
		const entry = isJsonObject(servers.signet) ? servers.signet : {};
		const command = Array.isArray(entry.command) ? entry.command : [];
		return readMcpLauncher({ command: command[0], args: command.slice(1), env: entry.environment });
	}

	private registerMcpServer(existing: ReturnType<typeof readMcpLauncher>, save: Save): void {
		const configPath = this.getConfigPath();
		const resolvedMcp = resolveHarnessMcpCommand("opencode", existing);
		const mcpCommand = [resolvedMcp.command, ...resolvedMcp.args];
		const environment: Record<string, string> = { ...buildSignetRuntimeEnv({ apiKey: null }), ...resolvedMcp.env };

		writeConfigValue(save, configPath, ["mcp", "signet"], {
			type: "local",
			command: mcpCommand,
			...(Object.keys(environment).length > 0 ? { environment } : {}),
			enabled: true,
		});
	}

	private static readonly PIPELINE_AGENT_CONFIG: JsonObject = {
		prompt: OPENCODE_PIPELINE_SYSTEM_PROMPT,
		permission: { "*": "deny" },
		hidden: true,
		steps: 1,
		mode: "all",
	};

	private registerPipelineAgent(save: Save): void {
		const configPath = this.getConfigPath();
		this.readConfig(configPath);
		writeConfigValue(save, configPath, ["agent", OPENCODE_PIPELINE_AGENT], {
			...OpenCodeConnector.PIPELINE_AGENT_CONFIG,
		});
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
