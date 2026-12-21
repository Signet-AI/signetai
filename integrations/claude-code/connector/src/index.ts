import { hookLifecycle } from "./hook-lifecycle.js";
import { NodeTransport, resolveTarget } from "@signet/sdk/node";
import { spawnHidden } from "@signet/core";
import { SignetUnauthorizedError } from "@signet/sdk";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	BaseConnector,
	type InstallLedger,
	type InstallResult,
	type UninstallResult,
	atomicWriteJson,
	buildHookCommand,
	isJsonObject,
	isSignetGeneratedFile,
	isSignetHookCommand,
	parseHookCommand,
	resolveHarnessMcpCommand,
	resolveSignetCliCommand,
	readMcpLauncher,
	mcpFromCli,
	cliFromMcp,
	type ResolvedCommand,
} from "@signet/connector-base";
import { expandHome, resolvePromptSubmitTimeoutMs, resolveSessionStartTimeoutFromEnv } from "@signet/core";

export interface ConnectorConfig {
	daemonUrl?: string;
	hooks?: {
		sessionStart?: boolean;
		userPromptSubmit?: boolean;
		preCompact?: boolean;
		sessionEnd?: boolean;
		stop?: boolean;
	};
}

export interface SessionContext {
	projectPath?: string;
	sessionId?: string;
	harness?: string;
	transcriptPath?: string;
}

const WAKE_HOOK_TIMEOUT_SECONDS = 3600;
const PRE_COMPACTION_DAEMON_WAIT_MS = 5_000;
const SESSION_END_HOOK_TIMEOUT_SECONDS = 15;
const HOOK_GRACE_MS = 5_000;

function readClaudeSettings(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8"));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`Refusing to modify ${path}: could not parse JSON (${reason})`);
	}
	if (!isJsonObject(parsed)) throw new Error(`Refusing to modify ${path}: settings must be a JSON object`);
	if (parsed.hooks !== undefined && !isJsonObject(parsed.hooks)) {
		throw new Error(`Refusing to modify ${path}: hooks must be a JSON object`);
	}
	return parsed;
}

function signetHookName(hook: unknown): string | undefined {
	const command = isJsonObject(hook) ? hook.command : undefined;
	if (typeof command !== "string" || !isSignetHookCommand(command, "claude-code")) return undefined;
	return parseHookCommand(command)?.args[0];
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".claude");
}

function claudeJsonPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(
		env.CLAUDE_CONFIG_DIR?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(),
		".claude.json",
	);
}

function readClaudeMcpSettings(): Record<string, unknown> | undefined {
	const path = claudeJsonPath();
	if (!existsSync(path)) return {};
	try {
		const config: unknown = JSON.parse(readFileSync(path, "utf-8"));
		return isJsonObject(config) ? config : undefined;
	} catch {
		return undefined;
	}
}

function innerHooks(group: unknown): unknown[] | undefined {
	const inner = isJsonObject(group) ? group.hooks : undefined;
	return Array.isArray(inner) ? inner : undefined;
}

function stripSignetGroups(groups: unknown[]): unknown[] {
	const kept: unknown[] = [];
	for (const group of groups) {
		if (!isJsonObject(group) || !Array.isArray(group.hooks)) {
			kept.push(group);
			continue;
		}
		const rest = group.hooks.filter((hook) => signetHookName(hook) === undefined);
		if (rest.length === group.hooks.length) kept.push(group);
		else if (rest.length > 0) kept.push({ ...group, hooks: rest });
	}
	return kept;
}

function withoutSignetHooks(hooks: unknown): Record<string, unknown> {
	const kept: Record<string, unknown> = {};
	if (!isJsonObject(hooks)) return kept;
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups)) {
			kept[event] = groups;
			continue;
		}
		const rest = stripSignetGroups(groups);
		if (rest.length > 0) kept[event] = rest;
	}
	return kept;
}

function nonEmpty(hooks: Record<string, unknown>): Record<string, unknown> | undefined {
	return Object.keys(hooks).length > 0 ? hooks : undefined;
}

export interface SessionStartResult {
	identity: {
		name: string;
		description?: string;
	};
	memories: Array<{
		id: number;
		content: string;
		type: string;
		importance: number;
		created_at: string;
	}>;
	recentContext?: string;
	stableSystemPrompt?: string;
	dynamicContext?: string;
	inject: string;
	contextHash?: string;
	contextVersion?: number;
}

export interface SessionEndResult {
	success: boolean;
	status: "dispatched" | "dispatch_failed";
	memoriesExtracted: number;
}

export interface SessionEndFireAndForgetPayload {
	harness: "claude-code";
	sessionId?: string;
	transcriptPath?: string;
}

export async function dispatchSessionEndFireAndForget(
	daemonUrl: string,
	payload: SessionEndFireAndForgetPayload,
): Promise<boolean> {
	try {
		const launcher = resolveSignetCliCommand();
		const env = { ...process.env };
		if (!env.SIGNET_DAEMON_URL && !env.SIGNET_HOST && !env.SIGNET_PORT) env.SIGNET_DAEMON_URL = daemonUrl;
		const child = spawnHidden(launcher.command, [...launcher.args, "hook", "session-end", "--harness", "claude-code"], {
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
			env,
		});
		return await new Promise<boolean>((resolve) => {
			let spawned = false;
			let written = false;
			let settled = false;
			const finish = (success: boolean): void => {
				if (settled || (success && (!spawned || !written))) return;
				settled = true;
				child.unref();
				resolve(success);
			};
			child.once("spawn", () => {
				spawned = true;
				finish(true);
			});
			child.once("error", () => {
				console.warn("[signet] session-end dispatch startup failed");
				finish(false);
			});
			child.stdin.once("error", () => {
				console.warn("[signet] session-end dispatch input failed");
				finish(false);
			});
			child.stdin.end(JSON.stringify(payload), () => {
				written = true;
				finish(true);
			});
		});
	} catch {
		console.warn("[signet] session-end dispatch startup failed");
		return false;
	}
}
function hookTimeoutSeconds(budgetMs: number): number {
	return Math.ceil((budgetMs + HOOK_GRACE_MS) / 1_000);
}

function sessionStartHookTimeoutSeconds(): number {
	return hookTimeoutSeconds(resolveSessionStartTimeoutFromEnv());
}

function userPromptSubmitHookTimeoutSeconds(): number {
	return hookTimeoutSeconds(resolvePromptSubmitTimeoutMs(process.env.SIGNET_PROMPT_SUBMIT_TIMEOUT));
}
export class ClaudeCodeConnector extends BaseConnector {
	readonly name = "Claude Code";
	readonly harnessId = "claude-code";

	installHome(): string {
		return resolveHome();
	}

	getIconAsset(): string {
		return "claude.svg";
	}

	private config: ConnectorConfig;
	private daemonUrl: string;

	constructor(config: ConnectorConfig = {}) {
		super();
		this.config = config;
		this.daemonUrl = config.daemonUrl || "http://127.0.0.1:3850";
	}
	async install(basePath: string): Promise<InstallResult> {
		resolveSignetCliCommand();
		const expandedBasePath = expandHome(basePath);
		const ledger = this.ledger(expandedBasePath);
		const settingsPath = this.getConfigPath();
		const settings = readClaudeSettings(settingsPath);
		const filesWritten: string[] = [];
		const strippedAgentsPath = this.stripLegacySignetBlock(expandedBasePath);
		if (strippedAgentsPath !== null) {
			filesWritten.push(strippedAgentsPath);
		}
		const mcpConfig = readClaudeMcpSettings();
		this.configureHooks(ledger, settingsPath, settings, mcpConfig);
		filesWritten.push(settingsPath);
		const staleClaude = join(resolveHome(), "CLAUDE.md");
		if (existsSync(staleClaude) && isSignetGeneratedFile(readFileSync(staleClaude, "utf-8")))
			ledger.remove(staleClaude);
		const warnings = [...this.linkWorkspaceSkills(ledger, expandedBasePath, resolveHome())];
		const skipped = mcpConfig ? [] : [{ step: "mcp", reason: `could not parse ${claudeJsonPath()}`, required: true }];

		return {
			success: skipped.length === 0,
			message:
				skipped.length === 0
					? "Claude Code integration installed successfully"
					: `Claude Code MCP registration skipped: could not parse ${claudeJsonPath()}`,
			filesWritten,
			warnings,
			skipped,
		};
	}
	protected async removeSignatures(): Promise<UninstallResult> {
		const filesRemoved = [...this.unlinkWorkspaceSkills(resolveHome())];
		const settingsPath = this.getConfigPath();
		this.removeMcpServer();
		if (!existsSync(settingsPath)) return { filesRemoved };

		const settings = readClaudeSettings(settingsPath);
		if (!settings.hooks) return { filesRemoved };
		settings.hooks = nonEmpty(withoutSignetHooks(settings.hooks));
		atomicWriteJson(settingsPath, settings);
		return { filesRemoved, configsPatched: [settingsPath] };
	}
	isInstalled(): boolean {
		const settingsPath = this.getConfigPath();

		if (!existsSync(settingsPath)) return false;

		try {
			const content = readFileSync(settingsPath, "utf-8");
			const settings = JSON.parse(content);
			const groups: unknown = settings.hooks?.SessionStart;
			return (
				Array.isArray(groups) &&
				groups.some((group) => innerHooks(group)?.some((hook) => signetHookName(hook) === "session-start"))
			);
		} catch {
			return false;
		}
	}
	getConfigPath(): string {
		return join(resolveHome(), "settings.json");
	}
	getConfigPaths(): readonly string[] {
		return [this.getConfigPath(), claudeJsonPath()];
	}
	async onSessionStart(ctx: SessionContext): Promise<SessionStartResult | null> {
		try {
			const transport = new NodeTransport(await resolveTarget({ harness: "claude-code", configUrl: this.daemonUrl }), {
				hookLifecycle,
				headers: { "x-signet-runtime-path": "legacy" },
			});
			return await transport.post<SessionStartResult>(
				"/api/hooks/session-start",
				{ harness: "claude-code", project: ctx.projectPath, sessionKey: ctx.sessionId },
				{ timeoutMs: 5000 },
			);
		} catch (error) {
			console.warn(
				error instanceof SignetUnauthorizedError
					? "Signet session expired, run `signet login`"
					: "[signet] Session start delivery failed",
			);
			return null;
		}
	}
	protected dispatchSessionEnd(payload: SessionEndFireAndForgetPayload): Promise<boolean> {
		return dispatchSessionEndFireAndForget(this.daemonUrl, payload);
	}
	async onSessionEnd(ctx: SessionContext): Promise<SessionEndResult> {
		const dispatched = await this.dispatchSessionEnd({
			harness: "claude-code",
			sessionId: ctx.sessionId,
			transcriptPath: ctx.transcriptPath,
		});
		return { success: dispatched, status: dispatched ? "dispatched" : "dispatch_failed", memoriesExtracted: 0 };
	}

	private configureHooks(
		ledger: InstallLedger,
		settingsPath: string,
		settings: Record<string, unknown>,
		mcpConfig: Record<string, unknown> | undefined,
	): void {
		const hooksConfig = this.config.hooks || {
			sessionStart: true,
			userPromptSubmit: true,
			preCompact: true,
			sessionEnd: true,
			stop: true,
		};
		const existing = isJsonObject(settings.hooks)
			? Object.values(settings.hooks)
					.flatMap((groups) => (Array.isArray(groups) ? groups.flatMap((group) => innerHooks(group) ?? []) : []))
					.find((hook) => signetHookName(hook) !== undefined)
			: undefined;
		const launcher =
			isJsonObject(existing) && typeof existing.command === "string"
				? parseHookCommand(existing.command)?.launcher
				: undefined;
		const servers = isJsonObject(mcpConfig?.mcpServers) ? mcpConfig.mcpServers : {};
		const cli = resolveSignetCliCommand(launcher ?? cliFromMcp(readMcpLauncher(servers.signet)));
		const promptSubmitTimeout = userPromptSubmitHookTimeoutSeconds();

		const hooks: Record<string, unknown[]> = {};
		const wakeHook = {
			type: "command",
			command: buildHookCommand(cli, "wake", "claude-code"),
			asyncRewake: true,
			timeout: WAKE_HOOK_TIMEOUT_SECONDS,
		};

		if (hooksConfig.sessionStart !== false) {
			hooks.SessionStart = [
				{
					hooks: [
						{
							type: "command",
							command: buildHookCommand(cli, "session-start", "claude-code"),
							timeout: sessionStartHookTimeoutSeconds(),
						},
						wakeHook,
					],
				},
			];
		}

		if (hooksConfig.userPromptSubmit !== false) {
			hooks.UserPromptSubmit = [
				{
					hooks: [
						{
							type: "command",
							command: buildHookCommand(cli, "user-prompt-submit", "claude-code"),
							timeout: promptSubmitTimeout,
						},
					],
				},
			];
		}

		if (hooksConfig.userPromptSubmit !== false) {
			hooks.PreToolUse = [
				{
					hooks: [
						{
							type: "command",
							command: buildHookCommand(cli, "notifications", "claude-code", {
								args: ["--hook", "PreToolUse"],
								output: "hook-json",
							}),
							timeout: promptSubmitTimeout,
						},
					],
				},
			];
		}

		if (hooksConfig.preCompact !== false) {
			hooks.PreCompact = [
				{
					hooks: [
						{
							type: "command",
							command: buildHookCommand(cli, "pre-compaction", "claude-code"),
							timeout: hookTimeoutSeconds(PRE_COMPACTION_DAEMON_WAIT_MS),
						},
					],
				},
			];
		}

		if (hooksConfig.sessionEnd !== false) {
			hooks.SessionEnd = [
				{
					hooks: [
						{
							type: "command",
							command: buildHookCommand(cli, "session-end", "claude-code"),
							timeout: SESSION_END_HOOK_TIMEOUT_SECONDS,
						},
					],
				},
			];
		}

		const stopHooks: unknown[] = [];
		if (hooksConfig.stop !== false) {
			stopHooks.push({ type: "command", command: buildHookCommand(cli, "stop", "claude-code"), async: true });
		}
		if (hooksConfig.sessionStart !== false) stopHooks.push(wakeHook);
		if (stopHooks.length > 0) hooks.Stop = [{ hooks: stopHooks }];

		const merged = withoutSignetHooks(settings.hooks);
		for (const [event, groups] of Object.entries(hooks)) {
			const userGroups = merged[event];
			merged[event] = [...(Array.isArray(userGroups) ? userGroups : []), ...groups];
		}
		settings.hooks = nonEmpty(merged);

		ledger.write(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
		this.registerMcpServer(ledger, mcpConfig, launcher);
	}
	private registerMcpServer(
		ledger: InstallLedger,
		config: Record<string, unknown> | undefined,
		launcher?: ResolvedCommand,
	): void {
		if (!config) return;
		const existingMcp = isJsonObject(config.mcpServers) ? config.mcpServers : {};
		const mcp = resolveHarnessMcpCommand("claude-code", readMcpLauncher(existingMcp.signet) ?? mcpFromCli(launcher));
		config.mcpServers = {
			...existingMcp,
			signet: {
				type: "stdio",
				command: mcp.command,
				args: mcp.args,
				env: { ...mcp.env },
			},
		};

		ledger.write(claudeJsonPath(), `${JSON.stringify(config, null, 2)}\n`);
	}
	private removeMcpServer(): void {
		const path = claudeJsonPath();

		if (!existsSync(path)) return;

		let config: Record<string, unknown>;
		try {
			config = JSON.parse(readFileSync(path, "utf-8"));
		} catch {
			return;
		}

		if (config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)) {
			const mcp = config.mcpServers as Record<string, unknown>;
			const { signet: _signetMcp, ...restMcp } = mcp;
			if (Object.keys(restMcp).length === 0) {
				const { mcpServers: _mcpServers, ...restConfig } = config;
				config = restConfig;
			} else {
				config.mcpServers = restMcp;
			}
			atomicWriteJson(path, config);
		}
	}
}
export function createConnector(config?: ConnectorConfig): ClaudeCodeConnector {
	return new ClaudeCodeConnector(config);
}
export default ClaudeCodeConnector;
