import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
	BaseConnector,
	resolveSignetCliCommand,
	type InstallLedger,
	type InstallResult,
	type SkippedStep,
	type UninstallResult,
	atomicWriteText,
	isJsonObject,
} from "@signet/connector-base";
import { parseLenientJsonObject } from "@signet/connector-base/lenient-json";
import { attempt, expandHome, renderExecFileHiddenModule } from "@signet/core";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import { OPENCLAW_PLUGIN_PACKAGE, ensureOpenClawPluginPackage } from "./plugin-package";

export { OPENCLAW_PLUGIN_PACKAGE, ensureOpenClawPluginPackage } from "./plugin-package";

type Save = (path: string, text: string) => void;
const plainSave: Save = (path, text) => atomicWriteText(path, text);
const HOOK_FILES = {
	"HOOK.md": "# Agent Memory Hook (Signet)",
	"handler.js": "fetchDaemon(",
	"package.json": '"name": "agent-memory"',
	"MIGRATION.md": "# Signet OpenClaw Runtime Path Migration",
} as const;

export interface OpenClawConnectorOptions extends OpenClawInstallOptions {
	readonly version?: string;
	readonly signal?: AbortSignal;
	readonly pluginPackage?: typeof ensureOpenClawPluginPackage;
}

type JsonObject = Record<string, unknown>;
const OPENCLAW_PARSE_OPTIONS = { label: "OpenClaw config" } as const;

interface OpenClawConfigShape {
	hooks?: {
		internal?: {
			entries?: Record<string, { enabled?: boolean }>;
		};
	};
	plugins?: {
		allow?: string[];
		slots?: {
			memory?: string;
		};
		entries?: Record<
			string,
			{
				enabled?: boolean;
				config?: Record<string, unknown>;
				hooks?: {
					allowPromptInjection?: boolean;
					allowConversationAccess?: boolean;
					timeoutMs?: number;
					timeouts?: Record<string, number>;
				};
			}
		>;
		load?: {
			paths?: string[];
		};
	};
	agents?: {
		defaults?: {
			workspace?: string;
			memorySearch?: {
				enabled?: boolean;
			};
		};
	};
	signet?: Record<string, unknown>;
}

export interface OpenClawInstallOptions {
	configureWorkspace?: boolean;
	configureHooks?: boolean;
	runtimePath?: "plugin" | "legacy";
}

export type OpenClawRuntimeState = "plugin" | "legacy" | "dual" | null;

function readShape(path: string): OpenClawConfigShape | undefined {
	return attempt(() => parseLenientJsonObject(readFileSync(path, "utf-8"), OPENCLAW_PARSE_OPTIONS));
}

function signetEnabled(config: OpenClawConfigShape | undefined): boolean {
	const entries = config?.plugins?.entries;
	return (
		config?.hooks?.internal?.entries?.["signet-memory"]?.enabled === true ||
		entries?.["signet-memory-openclaw"]?.enabled === true ||
		entries?.["signet-memory"]?.enabled === true
	);
}

function mentionsSignet(config: OpenClawConfigShape | undefined): boolean {
	const allow = config?.plugins?.allow;
	return (
		signetEnabled(config) ||
		config?.plugins?.slots?.memory?.startsWith?.("signet-memory") === true ||
		(Array.isArray(allow) && allow.includes("signet-memory-openclaw"))
	);
}

function deepMerge(target: JsonObject, source: JsonObject): JsonObject {
	for (const key of Object.keys(source)) {
		const srcVal = source[key];
		const tgtVal = target[key];

		if (
			srcVal !== null &&
			typeof srcVal === "object" &&
			!Array.isArray(srcVal) &&
			tgtVal !== null &&
			typeof tgtVal === "object" &&
			!Array.isArray(tgtVal)
		) {
			deepMerge(tgtVal as JsonObject, srcVal as JsonObject);
		} else {
			target[key] = srcVal;
		}
	}
	return target;
}

function mergePluginAllow(pluginsObj: JsonObject, pluginName: string): { changed: boolean; warning?: string } {
	const rawAllow = pluginsObj.allow;
	if (rawAllow === undefined) {
		pluginsObj.allow = [pluginName];
		return { changed: true };
	}

	if (!Array.isArray(rawAllow)) {
		return {
			changed: false,
			warning: `plugins.allow has unexpected type (${typeof rawAllow}); cannot safely merge`,
		};
	}

	const current = rawAllow.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
	const next = current.includes(pluginName) ? current : [...current, pluginName];
	const unchanged = next.length === rawAllow.length && next.every((entry, i) => entry === rawAllow[i]);

	if (!unchanged) {
		pluginsObj.allow = next;
	}
	return { changed: !unchanged };
}

function removePluginAllow(pluginsObj: JsonObject, pluginName: string): { changed: boolean; warning?: string } {
	const rawAllow = pluginsObj.allow;
	if (rawAllow === undefined) {
		return { changed: false };
	}

	if (!Array.isArray(rawAllow)) {
		return {
			changed: false,
			warning: `plugins.allow has unexpected type (${typeof rawAllow}); cannot safely merge`,
		};
	}

	const next = rawAllow.filter(
		(entry): entry is string => typeof entry === "string" && entry.trim().length > 0 && entry !== pluginName,
	);
	const unchanged = next.length === rawAllow.length && next.every((entry, i) => entry === rawAllow[i]);

	if (!unchanged) {
		pluginsObj.allow = next;
	}
	return { changed: !unchanged };
}
function removeSignetCredentials(config: JsonObject): boolean {
	const plugins = isJsonObject(config.plugins) ? config.plugins : {};
	const entries = isJsonObject(plugins.entries) ? plugins.entries : {};
	const targets = [
		config.signet,
		...["signet-memory", "signet-memory-openclaw"].map((name) => {
			const entry = entries[name];
			return isJsonObject(entry) ? entry.config : undefined;
		}),
	];
	let removed = false;
	for (const target of targets) {
		if (!isJsonObject(target)) continue;
		for (const name of ["apiKey", "token", "SIGNET_API_KEY", "SIGNET_TOKEN"]) {
			if (Object.hasOwn(target, name)) {
				Reflect.deleteProperty(target, name);
				removed = true;
			}
		}
		if (isJsonObject(target.env))
			for (const name of ["SIGNET_API_KEY", "SIGNET_TOKEN"]) {
				if (Object.hasOwn(target.env, name)) {
					Reflect.deleteProperty(target.env, name);
					removed = true;
				}
			}
	}
	return removed;
}
function sanitizedBackup(prior: Buffer): string | Uint8Array {
	try {
		const config = parseLenientJsonObject(prior.toString("utf-8"), OPENCLAW_PARSE_OPTIONS);
		return removeSignetCredentials(config) ? `${JSON.stringify(config, null, 2)}\n` : prior;
	} catch {
		return prior;
	}
}
function writeOpenClawConfig(save: Save, configPath: string, config: JsonObject, indent: string | number): void {
	removeSignetCredentials(config);
	save(configPath, `${JSON.stringify(config, null, indent)}\n`);
}
export class OpenClawConnector extends BaseConnector {
	readonly name = "OpenClaw";
	readonly harnessId = "openclaw";
	private readonly options: OpenClawConnectorOptions;

	constructor(options: OpenClawConnectorOptions = {}) {
		super();
		this.options = options;
	}

	getIconAsset(): string {
		return "openclaw.svg";
	}
	async install(basePath: string, options: OpenClawInstallOptions = this.options): Promise<InstallResult> {
		const expandedBasePath = expandHome(basePath, this.getHomeDir());
		const ledger = this.ledger(expandedBasePath);
		const skipped: SkippedStep[] = [];
		const save: Save = (path, text) => {
			try {
				ledger.write(path, text, { backup: sanitizedBackup });
			} catch (error) {
				const reason = `could not save ${path}: ${error instanceof Error ? error.message : String(error)}`;
				skipped.push({ step: "config", reason, required: true });
				throw error;
			}
		};
		const filesWritten: string[] = [];
		const configsPatched: string[] = [];
		const warnings: string[] = [];
		const strippedAgentsPath = this.stripLegacySignetBlock(expandedBasePath);
		if (strippedAgentsPath !== null) {
			filesWritten.push(strippedAgentsPath);
		}

		const configureHooks = options.configureHooks ?? true;
		const configureWorkspace = options.configureWorkspace ?? true;
		const runtimePath = options.runtimePath ?? this.getConfiguredRuntimePath() ?? "plugin";

		const patch: JsonObject = {};
		if (configureWorkspace) {
			this.validateWorkspacePath(basePath);
			const ownershipWarnings = this.checkWorkspaceOwnership(expandedBasePath);
			warnings.push(...ownershipWarnings);
			deepMerge(patch, {
				agents: { defaults: { workspace: expandedBasePath } },
			});
		}
		if (configureHooks) {
			deepMerge(patch, {
				hooks: {
					internal: {
						entries: {
							"signet-memory": {
								enabled: runtimePath !== "plugin",
							},
						},
					},
				},
			});
		}

		if (runtimePath === "plugin") {
			deepMerge(patch, {
				plugins: {
					slots: {
						memory: "signet-memory-openclaw",
					},
					entries: {
						"signet-memory-openclaw": {
							enabled: true,
							hooks: {
								allowConversationAccess: true,
							},
							config: {
								daemonUrl: resolveSignetDaemonUrl(),
							},
						},
					},
				},
				agents: {
					defaults: {
						memorySearch: {
							enabled: false,
						},
					},
				},
			});
		}

		if (Object.keys(patch).length > 0) {
			if (runtimePath === "plugin") {
				const pluginResult = this.patchAllConfigsWithPlugin(patch, save);
				configsPatched.push(...pluginResult.patched);
				warnings.push(...pluginResult.warnings);
			} else {
				const patchResult = this.patchAllConfigs(patch, save);
				configsPatched.push(...patchResult.patched);
				warnings.push(...patchResult.warnings);
			}
		}

		filesWritten.push(...this.installHookFiles(expandedBasePath, ledger));
		if (runtimePath === "plugin" && skipped.length === 0)
			skipped.push(...(await this.installPluginPackage(expandedBasePath, ledger, save, warnings)));

		return {
			success: skipped.length === 0,
			message:
				skipped.length === 0
					? `OpenClaw integration installed (${runtimePath} path)`
					: `OpenClaw integration failed: ${skipped.map((step) => step.reason).join("; ")}`,
			filesWritten,
			configsPatched,
			skipped,
			...(warnings.length > 0 ? { warnings } : {}),
		};
	}

	private async installPluginPackage(
		basePath: string,
		ledger: InstallLedger,
		save: Save,
		warnings: string[],
	): Promise<readonly SkippedStep[]> {
		const { version, signal } = this.options;
		if (!version) return [{ step: "plugin-package", reason: "no Signet version to install", required: true }];
		const path = await (this.options.pluginPackage ?? ensureOpenClawPluginPackage)(basePath, version, { signal });
		if (!path)
			return [
				{ step: "plugin-package", reason: `could not install ${OPENCLAW_PLUGIN_PACKAGE}@${version}`, required: true },
			];
		for (const stateDir of this.getStateDirs()) {
			const link = join(stateDir, "extensions", "signet-memory-openclaw");
			if (ledger.link(path, link) === "conflict") warnings.push(`Left ${link} unchanged: Signet does not own it`);
		}
		const result = this.patchLoadPaths(dirname(path), save);
		warnings.push(...result.warnings);
		return [];
	}

	private getStateDirs(): string[] {
		const home = this.getHomeDir();
		const configured = [process.env.OPENCLAW_STATE_DIR, process.env.CLAWDBOT_STATE_DIR, process.env.OPENCLAW_STATE_HOME]
			.map((value) => value?.trim())
			.filter((value): value is string => Boolean(value))
			.map((value) => resolve(expandHome(value, home)));
		const found = [".openclaw", ".clawdbot", ".moldbot", ".moltbot"]
			.map((name) => join(home, name))
			.filter((path) => existsSync(path));
		const dirs = [...configured, ...found];
		return [...new Set(dirs.length > 0 ? dirs : [join(home, ".openclaw")])];
	}

	private installRecovery(basePath: string): Promise<InstallResult> {
		return this.install(basePath, {
			configureWorkspace: false,
			runtimePath: this.getConfiguredRuntimePath() ?? "plugin",
		});
	}

	async repair(basePath: string): Promise<InstallResult> {
		return this.installRecovery(basePath);
	}

	async reinitialize(basePath: string): Promise<InstallResult> {
		return this.installRecovery(basePath);
	}
	async configureWorkspace(basePath: string): Promise<string[]> {
		this.validateWorkspacePath(basePath);
		const expandedBasePath = expandHome(basePath, this.getHomeDir());
		const ownershipWarnings = this.checkWorkspaceOwnership(expandedBasePath);
		for (const w of ownershipWarnings) {
			console.warn(w);
		}
		const result = this.patchAllConfigs(
			{
				agents: {
					defaults: {
						workspace: expandedBasePath,
					},
				},
			},
			plainSave,
		);
		return result.patched;
	}
	getDiscoveredConfigPaths(): string[] {
		return this.getConfigCandidates().filter((p) => existsSync(p));
	}
	getDiscoveredWorkspacePaths(): string[] {
		const workspaces: string[] = [];
		const seen = new Set<string>();

		for (const configPath of this.getDiscoveredConfigPaths()) {
			try {
				const config = parseLenientJsonObject(
					readFileSync(configPath, "utf-8"),
					OPENCLAW_PARSE_OPTIONS,
				) as OpenClawConfigShape;
				const rawWorkspace = config.agents?.defaults?.workspace;
				if (typeof rawWorkspace !== "string") {
					continue;
				}

				const trimmed = rawWorkspace.trim();
				if (trimmed.length === 0) {
					continue;
				}

				const expanded = resolve(expandHome(trimmed, this.getHomeDir()));
				if (seen.has(expanded)) {
					continue;
				}

				seen.add(expanded);
				workspaces.push(expanded);
			} catch {}
		}

		return workspaces;
	}
	protected async removeSignatures(basePath: string): Promise<UninstallResult> {
		const filesRemoved: string[] = [];
		const signet = this.getDiscoveredConfigPaths().filter((path) => mentionsSignet(readShape(path)));
		const configsPatched = signet.length > 0 ? this.disableSignet(signet) : [];
		const hookDir = join(expandHome(basePath, this.getHomeDir()), "hooks", "agent-memory");
		for (const [file, marker] of Object.entries(HOOK_FILES)) {
			const filePath = join(hookDir, file);
			if (existsSync(filePath) && readFileSync(filePath, "utf-8").includes(marker)) {
				rmSync(filePath);
				filesRemoved.push(filePath);
			}
		}
		if (existsSync(hookDir) && readdirSync(hookDir).length === 0) rmdirSync(hookDir);
		for (const stateDir of this.getStateDirs()) {
			const link = join(stateDir, "extensions", "signet-memory-openclaw");
			if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
			if (basename(readlinkSync(link)) !== "signet-memory-openclaw") continue;
			unlinkSync(link);
			filesRemoved.push(link);
		}

		return { filesRemoved, configsPatched };
	}

	private disableSignet(paths: readonly string[]): string[] {
		const hookResult = this.patchAllConfigs(
			{
				hooks: {
					internal: {
						entries: {
							"signet-memory": { enabled: false },
						},
					},
				},
			},
			plainSave,
			paths,
		);
		const pluginResult = this.patchAllConfigs(
			{
				plugins: {
					slots: {
						memory: "memory-core",
					},
					entries: {
						"signet-memory": { enabled: false },
						"signet-memory-openclaw": { enabled: false },
					},
				},
				agents: {
					defaults: {
						memorySearch: {
							enabled: true,
						},
					},
				},
			},
			plainSave,
			paths,
		);
		const allowResult = this.removePluginFromAllow("signet-memory-openclaw");

		return [...new Set([...hookResult.patched, ...pluginResult.patched, ...allowResult.patched])];
	}

	private removePluginFromAllow(pluginName: string): {
		patched: string[];
		warnings: string[];
	} {
		const patched: string[] = [];
		const warnings: string[] = [];

		for (const configPath of this.getDiscoveredConfigPaths()) {
			try {
				const raw = readFileSync(configPath, "utf-8");
				const config = parseLenientJsonObject(raw, OPENCLAW_PARSE_OPTIONS);
				const indent = this.detectIndent(raw);

				if (Array.isArray(config.plugins)) {
					const warning = `[signet/openclaw] Skipped plugins.allow patch for ${configPath}: plugins is in legacy array format; run install() first`;
					warnings.push(warning);
					console.warn(warning);
					continue;
				}

				const pluginsObj = isJsonObject(config.plugins) ? config.plugins : {};
				const allowResult = removePluginAllow(pluginsObj, pluginName);
				if (allowResult.warning) {
					const warning = `[signet/openclaw] Skipped plugins.allow patch for ${configPath}: ${allowResult.warning}`;
					warnings.push(warning);
					console.warn(warning);
				}
				if (!allowResult.changed) {
					continue;
				}

				config.plugins = pluginsObj;
				writeOpenClawConfig(plainSave, configPath, config, indent);
				patched.push(configPath);
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				const warning = `[signet/openclaw] Skipped plugins.allow patch for ${configPath}: ${message}`;
				warnings.push(warning);
				console.warn(warning);
			}
		}

		return { patched, warnings };
	}
	isInstalled(): boolean {
		return this.getDiscoveredConfigPaths().some((path) => signetEnabled(readShape(path)));
	}

	getRuntimeState(): OpenClawRuntimeState {
		let sawLegacy = false;
		let sawPlugin = false;

		for (const configPath of this.getDiscoveredConfigPaths()) {
			try {
				const config = parseLenientJsonObject(
					readFileSync(configPath, "utf-8"),
					OPENCLAW_PARSE_OPTIONS,
				) as OpenClawConfigShape;

				const pluginEntry =
					config.plugins?.entries?.["signet-memory-openclaw"]?.enabled === true ||
					config.plugins?.entries?.["signet-memory"]?.enabled === true;
				const pluginSlot =
					config.plugins?.slots?.memory === "signet-memory-openclaw" ||
					config.plugins?.slots?.memory === "signet-memory";
				const plugin = pluginEntry || pluginSlot;
				const legacy = config.hooks?.internal?.entries?.["signet-memory"]?.enabled === true;

				sawPlugin ||= plugin;
				sawLegacy ||= legacy;
				if (sawPlugin && sawLegacy) {
					return "dual";
				}
			} catch {}
		}

		if (sawPlugin) {
			return "plugin";
		}

		return sawLegacy ? "legacy" : null;
	}

	getConfiguredRuntimePath(): "plugin" | "legacy" | null {
		const state = this.getRuntimeState();
		if (state === "plugin" || state === "dual") {
			return "plugin";
		}
		if (state === "legacy") {
			return "legacy";
		}
		return null;
	}
	installHome(): string {
		return dirname(this.getConfigCandidates()[0] ?? this.getHomeDir());
	}
	getConfigPath(): string {
		const candidates = this.getConfigCandidates();
		for (const configPath of candidates) {
			if (existsSync(configPath)) {
				return configPath;
			}
		}
		return candidates[0];
	}
	getConfigPaths(): readonly string[] {
		return this.getConfigCandidates();
	}
	private validateWorkspacePath(p: string): void {
		const resolved = resolve(expandHome(p, this.getHomeDir()));
		const tmp = tmpdir();
		if (resolved.startsWith(tmp)) {
			throw new Error(`Refusing to set workspace to temp directory: ${resolved}`);
		}
	}
	private checkWorkspaceOwnership(resolved: string): string[] {
		const warnings: string[] = [];
		const home = this.getHomeDir();

		const homeSep = home.endsWith("/") ? home : `${home}/`;
		if (!resolved.startsWith(homeSep) && resolved !== home) {
			warnings.push(
				`[signet/openclaw] workspace path "${resolved}" is outside current user home "${home}". This is likely a misconfiguration.`,
			);
		}

		if (!existsSync(resolved)) {
			warnings.push(
				`[signet/openclaw] workspace path "${resolved}" does not exist. Run \`signet setup\` or create the directory manually.`,
			);
		}

		return warnings;
	}

	private getConfigCandidates(): string[] {
		const seen = new Set<string>();
		const candidates: string[] = [];
		const configFileNames = ["openclaw.json", "clawdbot.json", "moldbot.json", "moltbot.json"] as const;
		const namedConfigPairs = [
			{ dirName: "openclaw", fileName: "openclaw.json" },
			{ dirName: "clawdbot", fileName: "clawdbot.json" },
			{ dirName: "moldbot", fileName: "moldbot.json" },
			{ dirName: "moltbot", fileName: "moltbot.json" },
		] as const;

		const push = (rawPath: string | undefined) => {
			if (!rawPath) return;
			const expanded = expandHome(rawPath.trim(), this.getHomeDir());
			if (!expanded || seen.has(expanded)) return;
			seen.add(expanded);
			candidates.push(expanded);
		};

		const pushPathList = (raw: string | undefined) => {
			if (!raw) {
				return;
			}
			for (const pathEntry of raw.split(delimiter)) {
				push(pathEntry);
			}
		};
		pushPathList(process.env.OPENCLAW_CONFIG_PATH);
		pushPathList(process.env.CLAWDBOT_CONFIG_PATH);

		const home = this.getHomeDir();
		const stateDirs: string[] = [];
		const pushStateDir = (raw: string | undefined) => {
			if (!raw || raw.trim().length === 0) {
				return;
			}
			stateDirs.push(expandHome(raw.trim(), this.getHomeDir()));
		};
		pushStateDir(process.env.OPENCLAW_STATE_DIR);
		pushStateDir(process.env.CLAWDBOT_STATE_DIR);
		push(
			process.env.OPENCLAW_STATE_HOME
				? join(expandHome(process.env.OPENCLAW_STATE_HOME, this.getHomeDir()), "openclaw.json")
				: undefined,
		);

		for (const stateDir of stateDirs) {
			for (const filename of configFileNames) {
				push(join(stateDir, filename));
			}
		}
		push(
			process.env.OPENCLAW_HOME
				? join(expandHome(process.env.OPENCLAW_HOME, this.getHomeDir()), "openclaw.json")
				: undefined,
		);
		push(
			process.env.CLAWDBOT_HOME
				? join(expandHome(process.env.CLAWDBOT_HOME, this.getHomeDir()), "clawdbot.json")
				: undefined,
		);
		push(
			process.env.MOLDBOT_HOME
				? join(expandHome(process.env.MOLDBOT_HOME, this.getHomeDir()), "moldbot.json")
				: undefined,
		);
		push(
			process.env.MOLTBOT_HOME
				? join(expandHome(process.env.MOLTBOT_HOME, this.getHomeDir()), "moltbot.json")
				: undefined,
		);

		for (const pair of namedConfigPairs) {
			push(join(home, `.${pair.dirName}`, pair.fileName));
		}

		const xdgConfigHome = process.env.XDG_CONFIG_HOME
			? expandHome(process.env.XDG_CONFIG_HOME, this.getHomeDir())
			: join(home, ".config");
		const xdgStateHome = process.env.XDG_STATE_HOME
			? expandHome(process.env.XDG_STATE_HOME, this.getHomeDir())
			: join(home, ".local", "state");
		for (const pair of namedConfigPairs) {
			push(join(xdgConfigHome, pair.dirName, pair.fileName));
			push(join(xdgStateHome, pair.dirName, pair.fileName));
		}

		return candidates;
	}
	private patchAllConfigsWithPlugin(
		patch: JsonObject,
		save: Save,
	): {
		patched: string[];
		warnings: string[];
	} {
		if (isJsonObject(patch.plugins) && patch.plugins.allow !== undefined) {
			throw new Error("patchAllConfigsWithPlugin patch must not set plugins.allow; allowlist is merged separately");
		}

		const patched: string[] = [];
		const warnings: string[] = [];
		const pluginName = "signet-memory-openclaw";

		for (const configPath of this.getDiscoveredConfigPaths()) {
			try {
				const raw = readFileSync(configPath, "utf-8");
				const config = parseLenientJsonObject(raw, OPENCLAW_PARSE_OPTIONS);
				const indent = this.detectIndent(raw);
				if (Array.isArray(config.plugins)) {
					const oldArray = config.plugins as string[];
					const entries: JsonObject = {};
					for (const name of oldArray) {
						entries[name] = { enabled: true };
					}
					config.plugins = { entries };
				}
				{
					const pluginsObj = isJsonObject(config.plugins) ? config.plugins : {};
					const entriesObj = isJsonObject(pluginsObj.entries) ? pluginsObj.entries : {};
					const OLD_NAME = "signet-memory";
					if (OLD_NAME in entriesObj && !(pluginName in entriesObj)) {
						entriesObj[pluginName] = entriesObj[OLD_NAME];
						delete entriesObj[OLD_NAME];
						pluginsObj.entries = entriesObj;
						config.plugins = pluginsObj;
					} else if (OLD_NAME in entriesObj && pluginName in entriesObj) {
						delete entriesObj[OLD_NAME];
						pluginsObj.entries = entriesObj;
						config.plugins = pluginsObj;
					}
				}
				if (config.signet && typeof config.signet === "object") {
					const legacySignet = config.signet as JsonObject;
					const pluginsObj = isJsonObject(config.plugins) ? config.plugins : { entries: {} };
					const entriesObj = isJsonObject(pluginsObj.entries) ? pluginsObj.entries : {};
					const pluginEntry = (entriesObj[pluginName] ?? { enabled: true }) as JsonObject;
					const pluginConfig = isJsonObject(pluginEntry.config) ? pluginEntry.config : {};

					if (legacySignet.daemonUrl) {
						pluginConfig.daemonUrl = legacySignet.daemonUrl;
					}
					pluginEntry.config = pluginConfig;
					pluginEntry.enabled = true;
					entriesObj[pluginName] = pluginEntry;
					pluginsObj.entries = entriesObj;
					config.plugins = pluginsObj;
					config.signet = undefined;
				}

				const pluginsObj = isJsonObject(config.plugins) ? config.plugins : {};
				const allowResult = mergePluginAllow(pluginsObj, pluginName);
				if (allowResult.warning) {
					const warning = `[signet/openclaw] Skipped plugins.allow patch for ${configPath}: ${allowResult.warning}`;
					warnings.push(warning);
					console.warn(warning);
				}
				config.plugins = pluginsObj;

				deepMerge(config, patch);
				writeOpenClawConfig(save, configPath, config, indent);
				patched.push(configPath);
			} catch (e) {
				const message = (e as Error).message || "unknown parse/write error";
				const warning = `[signet/openclaw] Skipped patch for ${configPath}: ${message}`;
				warnings.push(warning);
				console.warn(warning);
			}
		}

		return { patched, warnings };
	}

	private patchAllConfigs(
		patch: JsonObject,
		save: Save,
		paths: readonly string[] = this.getDiscoveredConfigPaths(),
	): {
		patched: string[];
		warnings: string[];
	} {
		const patched: string[] = [];
		const warnings: string[] = [];

		for (const configPath of paths) {
			try {
				this.patchConfig(configPath, patch, save);
				patched.push(configPath);
			} catch (e) {
				const message = (e as Error).message || "unknown parse/write error";
				const warning = `[signet/openclaw] Skipped patch for ${configPath}: ${message}`;
				warnings.push(warning);
				console.warn(warning);
			}
		}

		return { patched, warnings };
	}

	private patchConfig(configPath: string, patch: JsonObject, save: Save): void {
		const raw = readFileSync(configPath, "utf-8");
		const config = parseLenientJsonObject(raw, OPENCLAW_PARSE_OPTIONS);

		const indent = this.detectIndent(raw);
		deepMerge(config, patch);
		writeOpenClawConfig(save, configPath, config, indent);
	}
	patchLoadPaths(searchPath: string, save: Save = plainSave): { patched: string[]; warnings: string[] } {
		const patched: string[] = [];
		const warnings: string[] = [];
		const pluginName = "signet-memory-openclaw";

		for (const configPath of this.getDiscoveredConfigPaths()) {
			try {
				const raw = readFileSync(configPath, "utf-8");
				const config = parseLenientJsonObject(raw, OPENCLAW_PARSE_OPTIONS);
				const indent = this.detectIndent(raw);
				if (Array.isArray(config.plugins)) {
					const warning = `[signet/openclaw] Skipped load.paths patch for ${configPath}: plugins is in legacy array format; run install() first`;
					warnings.push(warning);
					console.warn(warning);
					continue;
				}

				const pluginsObj = isJsonObject(config.plugins) ? config.plugins : {};
				const rawLoad = pluginsObj.load;
				if (Array.isArray(rawLoad)) {
					const warning = `[signet/openclaw] Skipped load.paths patch for ${configPath}: plugins.load is array-shaped; run install() first`;
					warnings.push(warning);
					console.warn(warning);
					continue;
				}
				if (rawLoad !== undefined && !isJsonObject(rawLoad)) {
					const warning = `[signet/openclaw] Skipped load.paths patch for ${configPath}: plugins.load has unexpected type (${typeof rawLoad}); cannot safely merge`;
					warnings.push(warning);
					console.warn(warning);
					continue;
				}
				const loadObj = isJsonObject(rawLoad) ? rawLoad : {};
				const rawPaths = loadObj.paths;
				const existingPaths = Array.isArray(rawPaths)
					? rawPaths.filter((entry): entry is string => typeof entry === "string")
					: [];

				let dirty = false;
				if (!existingPaths.includes(searchPath)) {
					loadObj.paths = [...existingPaths, searchPath];
					pluginsObj.load = loadObj;
					dirty = true;
				}

				const allowResult = mergePluginAllow(pluginsObj, pluginName);
				if (allowResult.warning) {
					const warning = `[signet/openclaw] Skipped plugins.allow patch for ${configPath}: ${allowResult.warning}`;
					warnings.push(warning);
					console.warn(warning);
				}
				if (allowResult.changed) {
					dirty = true;
				}

				if (dirty) {
					config.plugins = pluginsObj;
					writeOpenClawConfig(save, configPath, config, indent);
					patched.push(configPath);
				}
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				const warning = `[signet/openclaw] Skipped load.paths patch for ${configPath}: ${message}`;
				warnings.push(warning);
				console.warn(warning);
			}
		}

		return { patched, warnings };
	}
	installHookFiles(basePath: string, ledger: InstallLedger = this.ledger(basePath)): string[] {
		const hookDir = join(basePath, "hooks", "agent-memory");

		const hookMd = `---
name: agent-memory
description: "Signet memory integration"
---

# Agent Memory Hook (Signet)

- \`/context\` - Load memory context
- \`/remember <content>\` - Save a memory
- \`/recall <query>\` - Search memories
`;

		const handlerJs = `${renderExecFileHiddenModule()}
const launcher = ${JSON.stringify(resolveSignetCliCommand())};
async function fetchDaemon(path, body) {
 const event = path.split("/").pop();
 return new Promise((resolve, reject) => {
  const child = execFileHidden(launcher.command, [...launcher.args, "hook", event, "--harness", "openclaw", "--json"], {timeout: 20000, maxBuffer: 1024 * 1024}, (error, stdout, stderr) => {
   if (error) { reject(new Error(stderr.trim() || "Signet hook command failed")); return; }
   try { resolve(JSON.parse(stdout)); } catch (failure) { reject(failure); }
  });
  child.stdin.end(JSON.stringify(body));
 });
}

let sharedRecallFormatter;
async function recallMessage(data) {
  if (typeof data?.message === "string") return data.message;
  const rows = Array.isArray(data?.results) ? data.results : [];
  if (rows.length === 0) {
    return "No matching memories found.";
  }

  try {
    sharedRecallFormatter ??= (await import("@signet/core")).formatRecallText;
    if (typeof sharedRecallFormatter === "function") {
      return sharedRecallFormatter(data);
    }
  } catch {
    // Older standalone hook installs may not have @signet/core resolvable.
    // Keep a compact compatibility path instead of dumping raw JSON into
    // the prompt.
  }

  const method = typeof data?.method === "string" ? data.method : "hybrid";
  const lines = [\`Found \${rows.length} \${rows.length === 1 ? "memory" : "memories"} (\${method}).\`];
  for (const row of rows.slice(0, 8)) {
    const score = typeof row?.score === "number" ? \`[\${Math.round(row.score * 100)}%] \` : "";
    const id = typeof row?.id === "string" && row.id ? \`id: \${row.id}; \` : "";
    lines.push(\`- \${score}\${id}\${row?.content ?? ""}\`);
  }
  return lines.join("\\n");
}
const handler = async (event) => {
  // When the plugin runtime path is active, legacy hooks are disabled
  // to prevent duplicate capture/recall. Set SIGNET_RUNTIME_PATH=plugin
  // in your environment to use the plugin path exclusively.
  if (process.env.SIGNET_RUNTIME_PATH === "plugin") return;

  if (event.type !== "command") return;
  const args = event.context?.args || "";

  switch (event.action) {
    case "remember":
      if (!args.trim()) { event.messages.push("Usage: /remember <content>"); return; }
      try {
        await fetchDaemon("/api/hooks/remember", {
          harness: "openclaw", who: "openclaw", content: args.trim(),
        });
        event.messages.push(\`saved: \${args.trim().slice(0, 50)}...\`);
      } catch (e) { event.messages.push(\`Error: \${e.message}\`); }
      break;
    case "recall":
      if (!args.trim()) { event.messages.push("Usage: /recall <query>"); return; }
      try {
        const data = await fetchDaemon("/api/hooks/recall", {
          harness: "openclaw", query: args.trim(),
        });
        event.messages.push(await recallMessage(data));
      } catch (e) { event.messages.push(\`Error: \${e.message}\`); }
      break;
    case "context":
      try {
        const data = await fetchDaemon("/api/hooks/session-start", {
          harness: "openclaw",
        });
        event.messages.push(data.inject || "no context");
      } catch (e) { event.messages.push(\`Error: \${e.message}\`); }
      break;
  }
};

export default handler;
`;

		const hookMdPath = join(hookDir, "HOOK.md");
		const handlerJsPath = join(hookDir, "handler.js");
		const packageJsonPath = join(hookDir, "package.json");

		const migrationMd = `# Signet OpenClaw Runtime Path Migration

## Plugin vs Legacy Hooks

Signet supports two runtime paths for OpenClaw integration:

1. **Plugin path** (preferred): \`signet-memory-openclaw\` runtime
   plugin handles all memory operations directly.
2. **Legacy hook path** (compatibility): These handler.js files process
   /remember, /recall, and /context commands via daemon hook endpoints.

## Switching to Plugin Path

Set the environment variable before starting OpenClaw:

    SIGNET_RUNTIME_PATH=plugin

This disables legacy hooks so only the plugin handles memory operations.
Both paths cannot be active simultaneously per session — the daemon
enforces this via session claiming.

## When to Use Legacy Path

Keep legacy hooks active (the default) if:

- \`signet-memory-openclaw\` is not configured as an OpenClaw plugin
- You need command-based /remember and /recall without plugin support

## Safety

The daemon prevents duplicate capture/recall when both paths are
configured by rejecting session claims from the second path (HTTP 409).
`;

		const migrationMdPath = join(hookDir, "MIGRATION.md");

		const write = (path: string, text: string, file: keyof typeof HOOK_FILES): boolean =>
			ledger.write(path, text, { signet: [HOOK_FILES[file]] });
		write(hookMdPath, hookMd, "HOOK.md");
		write(handlerJsPath, handlerJs, "handler.js");
		write(
			packageJsonPath,
			`${JSON.stringify({ name: "agent-memory", version: "1.0.0", type: "module" }, null, 2)}\n`,
			"package.json",
		);
		write(migrationMdPath, migrationMd, "MIGRATION.md");

		return [hookMdPath, handlerJsPath, packageJsonPath, migrationMdPath];
	}
	private detectIndent(content: string): number {
		if (content.includes('    "')) return 4;
		return 2;
	}

	private getHomeDir(): string {
		const home = process.env.HOME;
		return typeof home === "string" && home.trim().length > 0 ? home.trim() : homedir();
	}
}
export function createConnector(): OpenClawConnector {
	return new OpenClawConnector();
}

export default OpenClawConnector;
