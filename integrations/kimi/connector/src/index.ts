import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { attempt } from "@signet/core/attempt";
import { parse as parseToml } from "smol-toml";
import {
	BaseConnector,
	type InstallLedger,
	type InstallResult,
	type UninstallResult,
	type CleanConfig,
	isSignetMcpServer,
	withoutMcpServer,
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
	isCommandOnPath,
	isJsonObject,
	type ResolvedCommand,
	valueAfter,
	writeConfigText,
} from "@signet/connector-base";
import {
	expandHome,
	resolvePromptSubmitTimeoutMs,
	resolveSessionStartTimeoutMs,
	resolveWorkspacePath,
} from "@signet/core";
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
			command: buildHookCommand(launcher, "session-start", "kimi", { output: "codex-json" }),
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

const TEXT_VALUE = /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*(?:#.*)?$/;
const MANAGED_VALUES = {
	event: TEXT_VALUE,
	command: TEXT_VALUE,
	matcher: /^(?:''|"")\s*(?:#.*)?$/,
	timeout: /^\d+\s*(?:#.*)?$/,
} as const;
const EMPTY_HOOKS = /^hooks[ \t]*=[ \t]*\[[ \t]*\][ \t]*\r?\n?/m;

function tomlLines(content: string): string[] {
	return content.split(/(?<=\n)/);
}

function managedValue(line: string, key: keyof typeof MANAGED_VALUES): RegExpExecArray | null {
	const value = valueAfter(line.replace(/\r?\n?$/, ""), key, "=");
	return value === undefined ? null : MANAGED_VALUES[key].exec(value);
}

function isManagedLine(line: string): boolean {
	return (["event", "command", "matcher", "timeout"] as const).some((key) => managedValue(line, key) !== null);
}

function signetHookCommand(lines: readonly string[]): string | undefined {
	return lines
		.flatMap((line) => {
			const [, literal, basic = ""] = managedValue(line, "command") ?? [];
			return [literal ?? basic.replace(/\\(["\\])/g, "$1")];
		})
		.find((command) => isSignetHookCommand(command, "kimi"));
}

export function removeSignetKimiHookBlocks(content: string): string {
	const lines = tomlLines(content);
	const removed = new Set<number>();
	for (const [start, header] of lines.entries()) {
		if (header.trim() !== "[[hooks]]") continue;
		const managed = [start];
		let end = start + 1;
		for (; end < lines.length; end++) {
			if (isManagedLine(lines[end])) managed.push(end);
			else if (!/^\s*(?:#|$)/.test(lines[end])) break;
		}
		const complete = end === lines.length || lines[end].trimStart().startsWith("[");
		if (!complete || signetHookCommand(managed.map((index) => lines[index])) === undefined) continue;
		if (lines[start - 1]?.trim() === SIGNET_HOOK_COMMENT) managed.push(start - 1);
		for (const index of managed) removed.add(index);
	}
	return lines.filter((_line, index) => !removed.has(index)).join("");
}

function isSignetHook(hook: unknown): boolean {
	return isJsonObject(hook) && typeof hook.command === "string" && isSignetHookCommand(hook.command, "kimi");
}

function readToml(text: string): Record<string, unknown> {
	return parseToml(text, { integersAsBigInt: true });
}

function withSignetHooks(content: string, entries: readonly KimiHookEntry[]): string | null {
	const cleaned = removeSignetKimiHookBlocks(content);
	const blocks = entries.map((entry) => `${serializeHookEntry(entry)}\n`).join("");
	const before = attempt(() => readToml(content));
	const base = blocks !== "" && isDeepStrictEqual(before?.hooks, []) ? cleaned.replace(EMPTY_HOOKS, "") : cleaned;
	const text = `${base}${blocks === "" || base === "" || base.endsWith("\n") ? "" : "\n"}${blocks}`;
	if (before === undefined) return signetHookCommand(tomlLines(cleaned)) === undefined ? text : null;
	const { hooks: found = [], ...settings } = before;
	const mine = Array.isArray(found) ? found.filter((hook) => !isSignetHook(hook)) : [found];
	const { hooks = [], ...rest } = attempt(() => readToml(text)) ?? {};
	const wanted = [...mine, ...[readToml(blocks).hooks ?? []].flat()];
	return isDeepStrictEqual(rest, settings) && isDeepStrictEqual([hooks].flat(), wanted) ? text : null;
}

function unsafeEdit(path: string, content: string): Error {
	const command = signetHookCommand(tomlLines(removeSignetKimiHookBlocks(content)));
	const cause =
		command === undefined
			? "Its hooks setting is not a list of [[hooks]] tables; change that"
			: `The Signet hook "${command}" was changed by hand. Move your own settings out of that [[hooks]] table`;
	return new Error(`Cannot update ${path} without changing your own settings. ${cause}, then connect again`);
}

function patchConfigToml(ledger: InstallLedger, path: string, entries: readonly KimiHookEntry[]): boolean {
	const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";
	const updated = withSignetHooks(existing, entries);
	if (updated === null) throw unsafeEdit(path, existing);
	if (ledger.write(path, updated, { write: writeConfigText })) return true;
	keepSignetApiKeyFilePrivate(path);
	return false;
}

function cleanConfigToml(content: string): string | null {
	return withSignetHooks(content, []);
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
	isDetected(): boolean {
		return super.isDetected() || isCommandOnPath("kimi");
	}

	protected getMcpJsonPath(): string {
		return join(this.getKimiHome(), "mcp.json");
	}

	async install(basePath: string): Promise<InstallResult> {
		const configPath = this.getConfigPath();
		const mcpPath = this.getMcpJsonPath();
		const config = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
		if (withSignetHooks(config, []) === null) throw unsafeEdit(configPath, config);
		const warnings: string[] = [];
		const existing = readMcpLauncher(readMcpJson(mcpPath)?.mcpServers?.signet);
		const hook = readHookLauncher(configPath, warnings);
		const launcher = resolveSignetCliCommand(hook ?? cliFromMcp(existing));
		const mcp = resolveHarnessMcpCommand("kimi", existing ?? mcpFromCli(hook));
		const auth = await resolveInstallApiKey();
		const filesWritten: string[] = [];
		const configsPatched: string[] = [];
		if (auth.warning) warnings.push(auth.warning);
		const expandedBasePath = expandHome(basePath || resolveWorkspacePath().path);
		const ledger = this.ledger(expandedBasePath);
		const strippedAgentsPath = this.stripLegacySignetBlock(expandedBasePath);
		if (strippedAgentsPath !== null) {
			filesWritten.push(strippedAgentsPath);
		}

		const kimiHome = this.getKimiHome();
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

	protected configCleaners(): Readonly<Record<string, CleanConfig>> {
		return { [this.getConfigPath()]: cleanConfigToml, [this.getMcpJsonPath()]: withoutMcpServer };
	}

	protected removeSignatures(): UninstallResult {
		return { filesRemoved: this.unlinkWorkspaceSkills(this.getKimiHome()), configsPatched: this.cleanConfigs() };
	}

	isInstalled(): boolean {
		const configPath = this.getConfigPath();
		if (existsSync(configPath) && signetHookCommand(tomlLines(readFileSync(configPath, "utf-8")))) return true;
		return isSignetMcpServer(readMcpJson(this.getMcpJsonPath())?.mcpServers?.signet);
	}
}

export default KimiConnector;
