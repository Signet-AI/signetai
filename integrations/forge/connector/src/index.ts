import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	BaseConnector,
	type InstallResult,
	type UninstallResult,
	atomicWriteJson,
	buildSignetRuntimeEnv,
	isJsonObject,
	isSignetGeneratedFile,
	projectIdentity,
	removeGeneratedIdentity,
	readTrimmedEnv,
	resolveInstallApiKey,
	readMcpLauncher,
	type ResolvedCommand,
	resolveSignetMcpCommand,
	resolveHarnessMcpCommand,
} from "@signet/connector-base";
import { expandHome, hasValidIdentity, loadIdentityMode } from "@signet/core";

const SIGNET_FORGE_MARKER = "Managed by Signet (@signet/connector-forge)";

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.FORGE_CONFIG?.trim();
	if (configured) return resolve(expandHome(configured));
	const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
	const legacyPath = join(home, "forge");
	return existsSync(legacyPath) ? legacyPath : join(home, ".forge");
}

type JsonObject = Record<string, unknown>;

interface ForgeMcpStdioServer {
	readonly command: string;
	readonly args?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
}

interface ForgeMcpHttpServer {
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
}

type ForgeMcpServer = ForgeMcpStdioServer | ForgeMcpHttpServer;

function getHomeDir(): string {
	const home = readTrimmedEnv("HOME");
	return home ?? homedir();
}

function readJsonObject(path: string): JsonObject {
	if (!existsSync(path)) return {};
	const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
	if (!isJsonObject(parsed)) {
		throw new Error("Forge MCP config must be a top-level object");
	}
	return parsed;
}

function readMcpServers(config: JsonObject): JsonObject {
	if (!("mcpServers" in config)) return {};
	if (isJsonObject(config.mcpServers)) return { ...config.mcpServers };
	throw new Error("Forge MCP config field 'mcpServers' must be an object");
}

function buildMcpServer(basePath: string, apiKey: string | undefined, existing?: ResolvedCommand): ForgeMcpServer {
	const mcp = resolveHarnessMcpCommand("forge", existing);
	return {
		command: mcp.command,
		...(mcp.args && mcp.args.length > 0 ? { args: mcp.args } : {}),
		env: { ...mcp.env, ...buildSignetRuntimeEnv({ basePath, apiKey: apiKey ?? null }) },
	};
}

export class ForgeConnector extends BaseConnector {
	readonly name = "ForgeCode";
	readonly harnessId = "forge";

	installHome(): string {
		return this.getForgeHome();
	}

	getIconAsset(): string {
		return "forge.svg";
	}

	protected getForgeHome(): string {
		return resolveHome();
	}

	getConfigPath(): string {
		return this.getMcpConfigPath();
	}
	getConfigPaths(): readonly string[] {
		return [this.getConfigPath(), this.identityTarget()];
	}

	async install(basePath: string): Promise<InstallResult> {
		resolveSignetMcpCommand();
		const auth = await resolveInstallApiKey();
		const filesWritten: string[] = [];
		const configsPatched: string[] = [];
		const expandedBasePath = expandHome(basePath || join(getHomeDir(), ".agents"));
		const identityMode = loadIdentityMode(expandedBasePath);

		if (!hasValidIdentity(expandedBasePath)) {
			return {
				success: false,
				message: `No valid Signet identity found at ${expandedBasePath}`,
				filesWritten,
				configsPatched,
			};
		}

		let config: JsonObject;
		try {
			config = readJsonObject(this.getMcpConfigPath());
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				success: false,
				message: `Failed to read ForgeCode MCP config: ${message}`,
				filesWritten,
				configsPatched,
			};
		}

		const ledger = this.ledger(expandedBasePath);
		const strippedAgentsPath = this.stripLegacySignetBlock(expandedBasePath);
		if (strippedAgentsPath !== null) filesWritten.push(strippedAgentsPath);
		const warnings = auth.warning ? [auth.warning] : [];

		const target = this.identityTarget();
		if (identityMode === "managed") {
			const projection = projectIdentity(ledger, expandedBasePath, target);
			if (projection === "written" || projection === "unchanged") filesWritten.push(target);
			if (projection === "user-owned") warnings.push(`Left ${target} unchanged: Signet did not generate it`);
		} else {
			removeGeneratedIdentity(ledger, target);
		}

		try {
			this.registerMcpServer(config, expandedBasePath, auth.apiKey);
			ledger.write(this.getMcpConfigPath(), `${JSON.stringify(config, null, 2)}\n`);
			configsPatched.push(this.getMcpConfigPath());
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				success: false,
				message: `ForgeCode integration install failed: ${message}`,
				filesWritten,
				configsPatched,
			};
		}

		warnings.push(...this.linkWorkspaceSkills(ledger, expandedBasePath, this.getForgeHome()));

		return {
			success: true,
			message: "ForgeCode integration installed successfully",
			warnings,
			filesWritten,
			configsPatched,
		};
	}

	protected async removeSignatures(): Promise<UninstallResult> {
		const filesRemoved: string[] = [];
		const configsPatched: string[] = [];

		const agentsPath = this.identityTarget();
		if (existsSync(agentsPath)) {
			const raw = readFileSync(agentsPath, "utf-8");
			if (isSignetGeneratedFile(raw) || raw.includes(SIGNET_FORGE_MARKER)) {
				rmSync(agentsPath, { force: true });
				filesRemoved.push(agentsPath);
			}
		}

		filesRemoved.push(...this.unlinkWorkspaceSkills(this.getForgeHome()));

		let config: JsonObject | null = null;
		try {
			config = readJsonObject(this.getMcpConfigPath());
		} catch {
			config = null;
		}
		if (config && this.removeMcpServer(config)) {
			if (Object.keys(config).length === 0) {
				rmSync(this.getMcpConfigPath(), { force: true });
				filesRemoved.push(this.getMcpConfigPath());
			} else {
				atomicWriteJson(this.getMcpConfigPath(), config);
				configsPatched.push(this.getMcpConfigPath());
			}
		}

		return { filesRemoved, configsPatched };
	}

	isInstalled(): boolean {
		try {
			const config = readJsonObject(this.getMcpConfigPath());
			return "signet" in readMcpServers(config);
		} catch {
			return false;
		}
	}

	static isHarnessInstalled(): boolean {
		const home = getHomeDir();
		return (
			existsSync(readTrimmedEnv("FORGE_CONFIG") ?? "") ||
			existsSync(join(home, "forge", ".mcp.json")) ||
			existsSync(join(home, ".forge", ".mcp.json")) ||
			existsSync(join(home, "forge")) ||
			existsSync(join(home, ".forge"))
		);
	}

	identityTarget(): string {
		return join(this.getForgeHome(), "AGENTS.md");
	}

	private getMcpConfigPath(): string {
		return join(this.getForgeHome(), ".mcp.json");
	}

	private registerMcpServer(config: JsonObject, basePath: string, apiKey: string | undefined): void {
		const servers = readMcpServers(config);
		servers.signet = buildMcpServer(basePath, apiKey, readMcpLauncher(servers.signet));
		config.mcpServers = servers;
	}

	private removeMcpServer(config: JsonObject): boolean {
		const servers = readMcpServers(config);
		if (!("signet" in servers)) return false;
		const { signet: _, ...rest } = servers;
		if (Object.keys(rest).length === 0) {
			Reflect.deleteProperty(config, "mcpServers");
		} else {
			config.mcpServers = rest;
		}
		return true;
	}
}

export const forgeConnector = new ForgeConnector();
export default ForgeConnector;
