export { captureRemoteSessionEnd } from "./capture";
export {
	HarnessConnectError,
	connectHarness,
	connectedHarnesses,
	connectorRegistryKey,
	disconnectHarness,
	forgetConnection,
	readConnectedHarnesses,
	recordConnection,
	refreshIdentity,
} from "./lifecycle";
export { type PendingRevoke, PendingRevokes } from "./revocations";
export {
	IDENTITY_FILES,
	isSignetGeneratedFile,
	projectIdentity,
	removeGeneratedFile,
	type IdentityName,
	type IdentityProjection,
	type IdentitySources,
} from "./identity";
import { removeSkillLinks } from "./workspace-links";
import { cliFromMcp, resolveSignetCliCommand } from "./launcher";
import type { ResolvedCommand } from "./config";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readManagedTrimmedEnv } from "./config";
import { InstallLedger } from "./ledger";
import { connectHarness, disconnectHarness } from "./lifecycle";
import { exclusive, holding } from "./lock";
import { capture, removeFile, transaction } from "./transaction";
import { atomicWriteText, canonical } from "./files";
export { capture, removeFile } from "./transaction";
export {
	type CleanConfig,
	cleanJson,
	restoreMcpServer,
	valueAfter,
	withoutMcpServer,
	isSignetMcpServer,
} from "./clean";
import type { CleanConfig } from "./clean";
export { isJsonObject, isExistingFile, readTrimmedEnv, readManagedTrimmedEnv, type ResolvedCommand } from "./config";
export {
	atomicWriteJson,
	atomicWriteText,
	keepSignetApiKeyFilePrivate,
	resolveSignetApiKey,
	writeConfigText,
} from "./files";
export {
	InstallLedger,
	type LedgerUninstall,
	type LedgerWriteOptions,
	type LinkOutcome,
} from "./ledger";
import { existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { attempt } from "@signet/core/attempt";
import {
	expandHome,
	resolveSignetDaemonUrl as resolveCoreSignetDaemonUrl,
	resolveWorkspacePath,
	stripSignetBlock,
} from "@signet/core";

export interface SkippedStep {
	readonly step: string;
	readonly reason: string;
	readonly required: boolean;
}

export interface InstallResult {
	success: boolean;
	message: string;
	filesWritten: string[];
	configsPatched?: string[];
	kept?: readonly string[];
	warnings?: string[];
	skipped?: readonly SkippedStep[];
}

export interface UninstallResult {
	filesRemoved: string[];
	configsPatched?: string[];
	kept?: readonly string[];
}

export type ConnectorHealthStatus = "healthy" | "degraded" | "unhealthy" | "needs-auth" | "unknown";

export interface ConnectorHealth {
	status: ConnectorHealthStatus;
	message: string;
}

export interface ConnectorRecoveryCapabilities {
	repair: boolean;
	reinitialize: boolean;
	reinitializeRequiresConfirmation: boolean;
}
export abstract class BaseConnector {
	abstract readonly name: string;
	abstract readonly harnessId: string;
	getIconAsset(): string | null {
		return null;
	}
	protected stripSignetBlock(content: string): string {
		return stripSignetBlock(content);
	}
	protected stripLegacySignetBlock(basePath: string): string | null {
		const agentsPath = join(basePath, "AGENTS.md");
		if (!existsSync(agentsPath)) return null;
		const raw = readFileSync(agentsPath, "utf-8");
		const cleaned = stripSignetBlock(raw);
		if (cleaned === raw) return null;
		const root = realpathSync(basePath);
		const parent = realpathSync(dirname(agentsPath));
		const rel = relative(root, join(parent, "AGENTS.md"));
		if (rel.startsWith("..") || isAbsolute(rel)) {
			throw new Error(`Target path escapes validated root: ${agentsPath}`);
		}
		const tmp = join(basePath, `.${randomBytes(6).toString("hex")}.tmp`);
		try {
			writeFileSync(tmp, cleaned, "utf-8");
			renameSync(tmp, agentsPath);
		} catch (err) {
			try {
				unlinkSync(tmp);
			} catch {}
			throw err;
		}
		return agentsPath;
	}
	installHome(): string {
		return dirname(this.getConfigPath());
	}
	installId(): string {
		return InstallLedger.id(this.harnessId, this.installHome());
	}
	openLedger(): InstallLedger {
		return new InstallLedger(this.installId(), (real, text, original) => {
			const cleaner = Object.entries(this.configCleaners()).find(
				([config]) => attempt(() => canonical(config)) === real,
			);
			return cleaner ? cleaner[1](text, original) : text;
		});
	}
	protected ledger(basePath: string): InstallLedger {
		const ledger = this.openLedger();
		if (!ledger.exists) this.removeSignatures(expandHome(basePath));
		return ledger.enter(expandHome(basePath));
	}
	protected configCleaners(): Readonly<Record<string, CleanConfig>> {
		return {};
	}
	protected cleanConfigs(): string[] {
		const unreadable: string[] = [];
		const cleaned = Object.entries(this.configCleaners()).flatMap(([path, clean]) => {
			if (!existsSync(path)) return [];
			const text = readFileSync(path, "utf-8");
			if (!/signet/i.test(text)) return [];
			const next = clean(text, "");
			if (next === null) unreadable.push(path);
			if (next === null || next === text) return [];
			capture(path);
			atomicWriteText(path, next);
			return [path];
		});
		if (unreadable.length > 0)
			throw new Error(`Cannot remove Signet entries from ${unreadable.join(", ")}: could not parse`);
		return cleaned;
	}
	exclusive<T>(run: () => Promise<T>, wait?: AbortSignal): Promise<T> {
		return exclusive(this.installId(), run, wait);
	}
	underHeldLock<T>(run: () => Promise<T>): Promise<T> {
		return holding(this.installId(), run);
	}
	transact<T>(basePath: string, run: () => Promise<T>): Promise<T> {
		return this.exclusive(() => transaction([...this.getInstallPaths(), join(expandHome(basePath), "AGENTS.md")], run));
	}
	protected linkWorkspaceSkills(ledger: InstallLedger, basePath: string, home: string): readonly string[] {
		return ledger
			.linkSkills(join(basePath, "skills"), join(home, "skills"))
			.map((path) => `Skipped skill link ${path}: the path exists and Signet does not own it`);
	}
	protected unlinkWorkspaceSkills(home: string): string[] {
		return removeSkillLinks(home);
	}
	identityTarget(): string | null {
		return null;
	}
	identityFooter(): string {
		return "";
	}
	abstract install(basePath: string): Promise<InstallResult>;
	protected abstract removeSignatures(basePath: string): UninstallResult;
	async uninstall(basePath: string): Promise<UninstallResult> {
		const workspace = expandHome(basePath);
		const ledger = this.openLedger();
		if (!ledger.ownedBy(workspace))
			throw new Error(
				`${this.name} is connected to the Signet workspace ${ledger.workspace}, not ${workspace}. Nothing was changed; disconnect it with --path ${ledger.workspace}`,
			);
		if (!ledger.exists) {
			const result = this.removeSignatures(workspace);
			const changed = result.filesRemoved.length + (result.configsPatched?.length ?? 0) > 0;
			if (changed && !this.isInstalled()) ledger.uninstall();
			return result;
		}
		const { removed, restored, kept } = ledger.uninstall();
		if (ledger.workspace !== null)
			throw new Error(
				`Cannot finish disconnecting ${this.name}: could not read or change ${ledger.unfinished.join(", ")}. Fix that, then disconnect again. Left in place: ${kept.join(", ")}`,
			);
		return { filesRemoved: [...removed], configsPatched: [...restored], kept };
	}
	isConnected(): boolean {
		const ledger = this.openLedger();
		return (!ledger.exists || ledger.workspace !== null) && this.isInstalled();
	}
	abstract isInstalled(): boolean;
	isDetected(): boolean {
		return existsSync(this.getConfigPath());
	}
	async inspectHealth(): Promise<ConnectorHealth> {
		try {
			if (this.isInstalled()) {
				return {
					status: "unknown",
					message: "Signet integration files are installed. This connector does not check runtime health.",
				};
			}
			if (this.isDetected()) {
				return { status: "degraded", message: "Harness detected; Signet integration is not configured." };
			}
			return { status: "unhealthy", message: "Signet integration is not installed." };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { status: "unknown", message: `Health inspection failed: ${message}` };
		}
	}
	getRecoveryCapabilities(): ConnectorRecoveryCapabilities {
		return {
			repair: true,
			reinitialize: true,
			reinitializeRequiresConfirmation: true,
		};
	}
	async repair(basePath: string): Promise<InstallResult> {
		return this.install(basePath);
	}
	async reinitialize(basePath: string): Promise<InstallResult> {
		return this.install(basePath);
	}
	getInstallPaths(): readonly string[] {
		return this.getConfigPaths();
	}
	getConfigPaths(): readonly string[] {
		return [this.getConfigPath()];
	}
	abstract getConfigPath(): string;
}

export {
	SIGNET_MCP_STDIO_WORKER_ENV,
	isSignetCliLauncher,
	cliFromMcp,
	mcpFromCli,
	HOOK_EVENTS,
	buildHookCommand,
	isSignetHookCommand,
	type HookEvent,
	parseHookCommand,
	parseHookLauncher,
	type HookOutput,
	type ParsedHookCommand,
	quoteCommandArg,
	readMcpLauncher,
	renderCommand,
	resolveSignetCliCommand,
	resolveSignetMcpCommand,
} from "./launcher";

export function resolveHarnessMcpCommand(
	harness: string,
	existing?: ResolvedCommand,
	runtime: string | null = null,
): ResolvedCommand {
	if (!/^[a-z][a-z0-9-]{0,63}$/.test(harness)) throw new Error("Invalid MCP harness");
	const cli = resolveSignetCliCommand(cliFromMcp(existing), runtime);
	const owned = new Set([
		"SIGNET_API_KEY",
		"SIGNET_TOKEN",
		"SIGNET_API_KEY_FILE",
		"SIGNET_DAEMON_URL",
		"SIGNET_AGENT_ID",
		"SIGNET_AGENT_WORKSPACE",
		"SIGNET_MCP_STDIO_WORKER",
		"SIGNET_PATH",
	]);
	const env = Object.fromEntries(Object.entries(existing?.env ?? {}).filter(([key]) => !owned.has(key)));
	return {
		command: cli.command,
		args: [...cli.args, "connector", "mcp", harness],
		...(Object.keys(env).length ? { env } : {}),
	};
}
export const MANAGED_DAEMON_URL_DEFAULT = "http://127.0.0.1:3850";
export const MANAGED_AGENT_ID_DEFAULT = "default";
export function isChildOf(candidate: string, parent: string): boolean {
	const rel = relative(parent, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
export function isCommandOnPath(command: string): boolean {
	return (process.env.PATH ?? "")
		.split(delimiter)
		.some((directory) => directory.length > 0 && existsSync(join(directory, command)));
}
function isExistingDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export function resolveSignetWorkspacePath(home = homedir()): string {
	return resolveWorkspacePath({ home, strict: true, requireExistingEnvPath: true }).path;
}

export function resolveSignetDaemonUrl(): string {
	return resolveCoreSignetDaemonUrl();
}

export function resolveSignetAgentId(): string {
	return readManagedTrimmedEnv("SIGNET_AGENT_ID") ?? MANAGED_AGENT_ID_DEFAULT;
}

export async function resolveInstallApiKey(): Promise<{ readonly apiKey?: string; readonly warning?: string }> {
	return {};
}

export function buildSignetRuntimeEnv(
	opts: { readonly basePath?: string; readonly apiKey?: string | null } = {},
): Record<string, string> {
	const env: Record<string, string> = {};
	if (opts.basePath) env.SIGNET_PATH = opts.basePath;

	return env;
}
export function resolveRemoteDaemonUrl(): string | null {
	return readManagedTrimmedEnv("SIGNET_DAEMON_URL") ? resolveSignetDaemonUrl() : null;
}

export function buildManagedExtensionEnvBootstrap(env: {
	readonly signetPath: string;
	readonly daemonUrl: string;
	readonly agentId: string;
	readonly apiKey?: string;
}): string {
	const isDefaultWorkspace = env.signetPath === join(homedir(), ".agents");
	const workspaceExists = isExistingDirectory(env.signetPath);
	if (!isDefaultWorkspace && !workspaceExists) {
		console.warn(
			`[signet] resolved workspace "${env.signetPath}" does not exist; not embedding it in the managed extension to avoid propagating a stale path (issue #1016).`,
		);
	}
	const signetPathBlock =
		isDefaultWorkspace || !workspaceExists
			? ""
			: `\t\tif (!__signetReadEnv("SIGNET_PATH")) {\n\t\t\tReflect.set(__signetRuntimeEnv, "SIGNET_PATH", ${JSON.stringify(env.signetPath)});\n\t\t}\n`;

	return `const __signetRuntimeProcess = Reflect.get(globalThis, "process");
if (__signetRuntimeProcess && typeof __signetRuntimeProcess === "object") {
	const __signetRuntimeEnv = Reflect.get(__signetRuntimeProcess, "env");
	const __signetReadEnv = (key) => {
		if (!__signetRuntimeEnv || typeof __signetRuntimeEnv !== "object") return undefined;
		const value = Reflect.get(__signetRuntimeEnv, key);
		return typeof value === "string" && value.trim().length > 0 ? value : undefined;
	};
	if (__signetRuntimeEnv && typeof __signetRuntimeEnv === "object") {
${signetPathBlock}
	}
}`;
}

export function managedExtensionFilePath(agentDir: string, filename: string): string {
	return join(agentDir, "extensions", filename);
}
export function buildManagedExtensionContent(params: {
	readonly bundle: string;
	readonly marker: string;
	readonly packageName: string;
	readonly entry: string;
	readonly env: {
		readonly signetPath: string;
		readonly daemonUrl: string;
		readonly agentId: string;
		readonly apiKey?: string;
	};
}): string {
	if (params.bundle.length === 0) {
		throw new Error(
			`Bundled extension content is empty. Rebuild ${params.packageName} and rerun the connector build so ${params.entry} is embedded.`,
		);
	}
	const bootstrap = buildManagedExtensionEnvBootstrap(params.env);
	return `// ${params.marker}
// Managed by Signet (${params.packageName})
// Source: ${params.entry}
// DO NOT EDIT - this file is overwritten by Signet setup/sync.

${bootstrap}

${params.bundle}`;
}

export function isManagedExtensionFile(filePath: string, marker: string): boolean {
	const content = readManagedExtensionFile(filePath);
	return content?.includes(marker) ?? false;
}

function readManagedExtensionFile(filePath: string): string | null {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
}

export function removeManagedExtensionFile(filePath: string, marker: string): boolean {
	if (!isManagedExtensionFile(filePath, marker)) return false;
	removeFile(filePath);
	return true;
}

export interface ConnectorInstallerOptions {
	readonly commandName?: string;
	readonly packageName?: string;
	readonly label?: string;
}

type ConnectorConstructor = new () => BaseConnector;

interface ParsedConnectorInstallerArgs {
	command: "install" | "uninstall" | "status";
	help?: boolean;
	url?: string;
	apiKeyStdin?: boolean;
	agentId?: string;
	path?: string;
}

function connectorInstallerUsage(harness: string, options: ConnectorInstallerOptions): string {
	const commandName = options.commandName ?? `signet-connector-${harness}`;
	const packageName = options.packageName ?? `@signet/connector-${harness}`;
	return `Usage: ${commandName} [install|uninstall|status] [options]

Options:
  --url <url>          Remote Signet daemon URL (sets SIGNET_DAEMON_URL)
  --api-key-stdin      Read the credential from stdin; never put it in argv
  --agent-id <id>      Signet agent id for this connector
  --path <path>        Signet workspace path (default: SIGNET_PATH or ~/.agents)
  -h, --help           Show this help

Examples:
  ${commandName} install --url http://host:3850 --api-key-stdin
  npx -y ${packageName} install --url http://host:3850 --api-key-stdin
`;
}

function takeConnectorInstallerValue(args: readonly string[], index: number, name: string): string {
	const value = args[index + 1];
	if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
	return value;
}

function parseConnectorInstallerArgs(argv: readonly string[]): ParsedConnectorInstallerArgs {
	const options: ParsedConnectorInstallerArgs = { command: "install" };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "install" || arg === "uninstall" || arg === "status") {
			options.command = arg;
			continue;
		}
		if (arg === "-h" || arg === "--help" || arg === "help") {
			options.help = true;
			continue;
		}
		if (arg === "--url" || arg === "--daemon-url") {
			options.url = takeConnectorInstallerValue(argv, i, arg);
			i++;
			continue;
		}
		if (arg === "--api-key" || arg === "--token")
			throw new Error("Inline credentials are not supported; use --api-key-stdin or signet login");
		if (arg === "--api-key-stdin") {
			options.apiKeyStdin = true;
			continue;
		}

		if (arg === "--agent-id") {
			options.agentId = takeConnectorInstallerValue(argv, i, arg);
			i++;
			continue;
		}
		if (arg === "--path" || arg === "-p") {
			options.path = takeConnectorInstallerValue(argv, i, arg);
			i++;
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	return options;
}

function setConnectorInstallerEnv(name: string, value: string | undefined): void {
	if (typeof value === "string" && value.trim().length > 0) process.env[name] = value.trim();
}

function printConnectorInstallerList(label: string, values: readonly string[] | undefined): void {
	if (!Array.isArray(values) || values.length === 0) return;
	console.log(`${label}:`);
	for (const value of values) console.log(`  - ${value}`);
}

export function runConnectorInstaller(
	harness: string,
	ConnectorClass: ConnectorConstructor,
	options: ConnectorInstallerOptions = {},
): void {
	const label = options.label ?? harness;
	async function main(): Promise<void> {
		const parsed = parseConnectorInstallerArgs(process.argv.slice(2));
		if (parsed.help) {
			console.log(connectorInstallerUsage(harness, options));
			return;
		}
		setConnectorInstallerEnv("SIGNET_DAEMON_URL", parsed.url);

		setConnectorInstallerEnv("SIGNET_AGENT_ID", parsed.agentId);
		const basePath = parsed.path || resolveWorkspacePath().path;
		const connector = new ConnectorClass();

		if (parsed.command === "status") {
			console.log(connector.isInstalled() ? `${label}: installed` : `${label}: not installed`);
			return;
		}

		if (parsed.command === "uninstall") {
			const result = await disconnectHarness(connector, basePath);
			console.log(`${label}: uninstalled`);
			printConnectorInstallerList("Files removed", result.filesRemoved);
			printConnectorInstallerList("Configs patched", result.configsPatched);
			printConnectorInstallerList("Left in place", result.kept);
			return;
		}

		if (parsed.url || parsed.apiKeyStdin || process.env.SIGNET_DAEMON_URL) {
			const cli = resolveSignetCliCommand();
			const args = [
				...cli.args,
				"connect",
				harness,
				"--path",
				basePath,
				...(parsed.url ? ["--url", parsed.url] : []),
				...(parsed.agentId ? ["--agent", parsed.agentId] : []),
				...(parsed.apiKeyStdin ? ["--api-key-stdin"] : []),
			];
			const child = spawn(cli.command, args, { stdio: "inherit", env: process.env });
			process.exitCode = await new Promise<number>((accept, reject) => {
				child.once("error", reject);
				child.once("exit", (code) => accept(code ?? 1));
			});
			return;
		}
		const result = await connectHarness(connector, basePath);
		console.log(result.message || `${label}: installed`);
		printConnectorInstallerList("Files written", result.filesWritten);
		printConnectorInstallerList("Configs patched", result.configsPatched);
		printConnectorInstallerList("Warnings", result.warnings);
	}

	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
