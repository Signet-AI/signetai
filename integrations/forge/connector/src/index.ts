import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	BaseConnector,
	type InstallResult,
	type UninstallResult,
	type CleanConfig,
	buildSignetRuntimeEnv,
	isJsonObject,
	isSignetMcpServer,
	projectIdentity,
	removeFile,
	removeGeneratedFile,
	readTrimmedEnv,
	resolveInstallApiKey,
	readMcpLauncher,
	type ResolvedCommand,
	resolveSignetMcpCommand,
	resolveHarnessMcpCommand,
	withoutMcpServer,
} from "@signet/connector-base";
import { expandHome, hasValidIdentity, loadIdentityMode, resolveWorkspacePath } from "@signet/core";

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
	isDetected(): boolean {
		return super.isDetected() || existsSync(join(resolveHome(), ".forge.toml"));
	}

	async install(basePath: string): Promise<InstallResult> {
		resolveSignetMcpCommand();
		const auth = await resolveInstallApiKey();
		const filesWritten: string[] = [];
		const configsPatched: string[] = [];
		const expandedBasePath = expandHome(basePath || resolveWorkspacePath().path);
		const identityMode = loadIdentityMode(expandedBasePath);

		if (!hasValidIdentity(expandedBasePath)) {
			return {
				success: false,
				message: `No valid Signet identity found at ${expandedBasePath}`,
				filesWritten,
				configsPatched,
			};
		}

		let existing: ResolvedCommand | undefined;
		try {
			existing = readMcpLauncher(readMcpServers(readJsonObject(this.getMcpConfigPath())).signet);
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
			ledger.remove(target);
		}

		try {
			const config = readJsonObject(this.getMcpConfigPath());
			const signet = buildMcpServer(expandedBasePath, auth.apiKey, existing);
			config.mcpServers = { ...readMcpServers(config), signet };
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

	protected configCleaners(): Readonly<Record<string, CleanConfig>> {
		return { [this.getMcpConfigPath()]: withoutMcpServer };
	}

	protected removeSignatures(): UninstallResult {
		const agentsPath = this.identityTarget();
		const filesRemoved = this.unlinkWorkspaceSkills(this.getForgeHome());
		if (removeGeneratedFile(agentsPath)) filesRemoved.push(agentsPath);
		else if (existsSync(agentsPath) && readFileSync(agentsPath, "utf-8").includes(SIGNET_FORGE_MARKER)) {
			removeFile(agentsPath);
			filesRemoved.push(agentsPath);
		}
		return { filesRemoved, configsPatched: this.cleanConfigs() };
	}

	isInstalled(): boolean {
		try {
			const config = readJsonObject(this.getMcpConfigPath());
			return isSignetMcpServer(readMcpServers(config).signet);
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
}

export const forgeConnector = new ForgeConnector();
export default ForgeConnector;
