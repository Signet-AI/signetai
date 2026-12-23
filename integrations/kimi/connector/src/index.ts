import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
	BaseConnector,
	type InstallLedger,
	type InstallResult,
	type UninstallResult,
	atomicWriteJson,
	keepSignetApiKeyFilePrivate,
	resolveHarnessMcpCommand,
	resolveSignetCliCommand,
	resolveInstallApiKey,
	buildHookCommand,
	isSignetHookCommand,
	parseHookLauncher,
	readMcpLauncher,
	cliFromMcp,
	mcpFromCli,
	isJsonObject,
	type ResolvedCommand,
	writeConfigText,
} from "@signet/connector-base";
import { expandHome, resolvePromptSubmitTimeoutMs, resolveSessionStartTimeoutMs } from "@signet/core";
function readHookLauncher(path: string, warnings: string[]): ResolvedCommand | undefined {
	if (!existsSync(path)) return undefined;
	const content = readFileSync(path, "utf-8");
	try {
		const config = parseToml(content);
		if (!Array.isArray(config.hooks)) return undefined;
		for (const hook of config.hooks) {
			if (!isJsonObject(hook) || typeof hook.command !== "string") continue;
			const launcher = parseHookLauncher(hook.command);
			if (launcher) return launcher;
		}
	} catch {
		warnings.push(`Signet could not parse ${path}; rediscovering the hook launcher.`);
	}
	return undefined;
}

export interface KimiMcpStdioConfig {
	readonly command: string;
	readonly args: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
}

const SIGNET_HOOK_COMMENT = "# Signet lifecycle hook (managed by signet)";

const KIMI_SESSION_START_GRACE_SECONDS = 5;
const KIMI_PROMPT_SUBMIT_GRACE_SECONDS = 2;
const SESSION_END_TIMEOUT_SECONDS = 30;

export interface KimiHookEntry {
	readonly event: "SessionStart" | "UserPromptSubmit" | "SessionEnd";
	readonly command: string;
	readonly timeout: number;
}

function readTimeoutEnv(name: string): string {
	const value = process.env[name];
	return typeof value === "string" ? value.trim() : "";
}

function resolveKimiSessionStartTimeoutSeconds(): number {
	const raw = readTimeoutEnv("SIGNET_SESSION_START_TIMEOUT") || readTimeoutEnv("SIGNET_FETCH_TIMEOUT");
	return Math.ceil(resolveSessionStartTimeoutMs(raw) / 1000) + KIMI_SESSION_START_GRACE_SECONDS;
}

function resolveKimiPromptSubmitTimeoutSeconds(): number {
	return (
		Math.ceil(resolvePromptSubmitTimeoutMs(readTimeoutEnv("SIGNET_PROMPT_SUBMIT_TIMEOUT")) / 1000) +
		KIMI_PROMPT_SUBMIT_GRACE_SECONDS
	);
}

export function buildKimiHookEntries(signetArgs: readonly string[]): KimiHookEntry[] {
	const launcher = { command: signetArgs[0] ?? "signet", args: signetArgs.slice(1) };
	return [
		{
			event: "SessionStart",
			command: buildHookCommand(launcher, "session-start", "kimi"),
			timeout: resolveKimiSessionStartTimeoutSeconds(),
		},
		{
			event: "UserPromptSubmit",
			command: buildHookCommand(launcher, "user-prompt-submit", "kimi"),
			timeout: resolveKimiPromptSubmitTimeoutSeconds(),
		},
		{
			event: "SessionEnd",
			command: buildHookCommand(launcher, "session-end", "kimi"),
			timeout: SESSION_END_TIMEOUT_SECONDS,
		},
	];
}

function tomlQuote(s: string): string {
	if (!s.includes("'")) return `'${s}'`;
	return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}

function serializeHookEntry(entry: KimiHookEntry): string {
	return [
		SIGNET_HOOK_COMMENT,
		"[[hooks]]",
		`event = ${tomlQuote(entry.event)}`,
		`command = ${tomlQuote(entry.command)}`,
		`timeout = ${entry.timeout}`,
	].join("\n");
}

function hookCommands(content: string): string[] {
	return content.split("\n").flatMap((line) => {
		const value = /^\s*command\s*=\s*(.*)$/.exec(line)?.[1];
		if (value === undefined) return [];
		const [, literal, basic] = /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*(?:#.*)?$/.exec(value) ?? [];
		return [literal ?? (basic ?? value.trim().slice(1, -1)).replace(/\\(['"\\])/g, "$1")];
	});
}

function isSignetKimiHookBlock(block: readonly string[]): boolean {
	return hookCommands(block.join("\n")).some((command) => isSignetHookCommand(command, "kimi"));
}
export function removeSignetKimiHookBlocks(content: string): string {
	const lines = content.split("\n");
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (line.trim() === "[[hooks]]") {
			const block: string[] = [line];
			let j = i + 1;
			while (j < lines.length && lines[j].trim() !== "[[hooks]]" && !/^\s*\[[^[]/.test(lines[j])) {
				block.push(lines[j]);
				j++;
			}
			if (isSignetKimiHookBlock(block)) {
				if (out.length > 0 && out[out.length - 1].trim() === SIGNET_HOOK_COMMENT) {
					out.pop();
				}
				i = j;
				continue;
			}
			out.push(...block);
			i = j;
			continue;
		}
		out.push(line);
		i++;
	}
	return `${out
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trimEnd()}\n`;
}

function patchConfigToml(ledger: InstallLedger, path: string, entries: readonly KimiHookEntry[]): boolean {
	const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";
	const cleaned = removeSignetKimiHookBlocks(existing).trimEnd();
	const blocks = entries.map(serializeHookEntry).join("\n\n");
	const updated = `${cleaned.length > 0 ? `${cleaned}\n\n` : ""}${blocks}\n`;
	if (ledger.write(path, updated, { write: writeConfigText })) return true;
	keepSignetApiKeyFilePrivate(path);
	return false;
}

function unpatchConfigToml(path: string): boolean {
	if (!existsSync(path)) return false;
	const content = readFileSync(path, "utf-8");
	if (!hookCommands(content).some((command) => isSignetHookCommand(command, "kimi"))) return false;
	const updated = removeSignetKimiHookBlocks(content);
	if (updated === content) return false;
	writeConfigText(path, updated);
	return true;
}

interface KimiMcpJson {
	mcpServers?: Record<string, unknown>;
	[key: string]: unknown;
}

function readMcpJson(path: string): KimiMcpJson | null {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		return parsed as KimiMcpJson;
	} catch {
		return null;
	}
}

function patchMcpJson(ledger: InstallLedger, path: string, config: KimiMcpJson, mcp: KimiMcpStdioConfig): boolean {
	const existingMcp =
		typeof config.mcpServers === "object" && config.mcpServers !== null && !Array.isArray(config.mcpServers)
			? config.mcpServers
			: {};
	const signetEntry = { command: mcp.command, args: [...mcp.args], ...(mcp.env ? { env: { ...mcp.env } } : {}) };
	if (existsSync(path) && JSON.stringify(existingMcp.signet) === JSON.stringify(signetEntry)) {
		ledger.write(path, readFileSync(path));
		return false;
	}
	return ledger.write(
		path,
		`${JSON.stringify({ ...config, mcpServers: { ...existingMcp, signet: signetEntry } }, null, 2)}\n`,
	);
}

function unpatchMcpJson(path: string): boolean {
	if (!existsSync(path)) return false;
	const config = readMcpJson(path);
	if (config === null) return false;
	if (
		typeof config.mcpServers !== "object" ||
		config.mcpServers === null ||
		Array.isArray(config.mcpServers) ||
		!("signet" in config.mcpServers)
	) {
		return false;
	}
	const { signet: _signet, ...restMcp } = config.mcpServers;
	if (Object.keys(restMcp).length === 0) {
		const { mcpServers: _mcpServers, ...restConfig } = config;
		atomicWriteJson(path, restConfig);
	} else {
		atomicWriteJson(path, { ...config, mcpServers: restMcp });
	}
	return true;
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	const current = env.KIMI_SHARE_DIR?.trim();
	if (current) return current;
	const legacy = env.KIMI_CODE_HOME?.trim();
	if (legacy) return legacy;
	const home = join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".kimi");
	if (existsSync(home)) return home;
	const legacyHome = join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".kimi-code");
	return existsSync(legacyHome) ? legacyHome : home;
}

export class KimiConnector extends BaseConnector {
	readonly name = "Kimi";
	readonly harnessId = "kimi";

	installHome(): string {
		return this.getKimiHome();
	}

	getIconAsset(): string {
		return "kimi.png";
	}

	protected getKimiHome(): string {
		return resolveHome();
	}

	getConfigPath(): string {
		return join(this.getKimiHome(), "config.toml");
	}
	getConfigPaths(): readonly string[] {
		return [this.getConfigPath(), this.getMcpJsonPath()];
	}

	protected getMcpJsonPath(): string {
		return join(this.getKimiHome(), "mcp.json");
	}

	async install(basePath: string): Promise<InstallResult> {
		const configPath = this.getConfigPath();
		const mcpPath = this.getMcpJsonPath();
		const warnings: string[] = [];
		const existing = readMcpLauncher(readMcpJson(mcpPath)?.mcpServers?.signet);
		const hook = readHookLauncher(configPath, warnings);
		const launcher = resolveSignetCliCommand(hook ?? cliFromMcp(existing));
		const mcp = resolveHarnessMcpCommand("kimi", existing ?? mcpFromCli(hook));
		const auth = await resolveInstallApiKey();
		const filesWritten: string[] = [];
		const configsPatched: string[] = [];
		if (auth.warning) warnings.push(auth.warning);
		const expandedBasePath = expandHome(basePath || join(homedir(), ".agents"));
		const ledger = this.ledger(expandedBasePath);
		const strippedAgentsPath = this.stripLegacySignetBlock(expandedBasePath);
		if (strippedAgentsPath !== null) {
			filesWritten.push(strippedAgentsPath);
		}

		const kimiHome = this.getKimiHome();
		this.pruneWorkspaceLinks(ledger, kimiHome);
		if (patchConfigToml(ledger, configPath, buildKimiHookEntries([launcher.command, ...launcher.args]))) {
			configsPatched.push(configPath);
		}
		warnings.push(...this.linkWorkspaceSkills(ledger, expandedBasePath, kimiHome));
		const mcpConfig = readMcpJson(mcpPath);
		const skipped = mcpConfig === null ? [{ step: "mcp", reason: `could not parse ${mcpPath}`, required: true }] : [];
		if (mcpConfig !== null && patchMcpJson(ledger, mcpPath, mcpConfig, mcp)) configsPatched.push(mcpPath);

		return {
			success: skipped.length === 0,
			message:
				skipped.length === 0
					? "Kimi integration installed — config.toml hooks + MCP server"
					: `Kimi MCP registration skipped: could not parse ${mcpPath}`,
			filesWritten,
			configsPatched,
			warnings,
			skipped,
		};
	}

	protected async removeSignatures(): Promise<UninstallResult> {
		const configsPatched: string[] = [];
		const configPath = this.getConfigPath();
		if (unpatchConfigToml(configPath)) {
			configsPatched.push(configPath);
		}
		const filesRemoved = [...this.unlinkWorkspaceSkills(this.getKimiHome())];
		const mcpPath = this.getMcpJsonPath();
		if (unpatchMcpJson(mcpPath)) {
			configsPatched.push(mcpPath);
		}

		return { filesRemoved, configsPatched };
	}

	isInstalled(): boolean {
		const configPath = this.getConfigPath();
		if (
			existsSync(configPath) &&
			hookCommands(readFileSync(configPath, "utf-8")).some((command) => isSignetHookCommand(command, "kimi"))
		) {
			return true;
		}
		const mcp = readMcpJson(this.getMcpJsonPath());
		return (
			mcp !== null &&
			typeof mcp.mcpServers === "object" &&
			mcp.mcpServers !== null &&
			!Array.isArray(mcp.mcpServers) &&
			"signet" in mcp.mcpServers
		);
	}
}

export default KimiConnector;
