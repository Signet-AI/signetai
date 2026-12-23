import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	BaseConnector,
	type InstallResult,
	MANAGED_DAEMON_URL_DEFAULT,
	type UninstallResult,
	buildManagedExtensionContent,
	isManagedExtensionFile,
	managedExtensionFilePath,
	removeManagedExtensionFile,
	resolveSignetAgentId,
	resolveInstallApiKey,
	resolveSignetDaemonUrl,
	resolveSignetWorkspacePath,
} from "@signet/connector-base";
import { createAgentDir } from "@signet/connector-base/agent-dir";
import { EXTENSION_BUNDLE } from "./extension-bundle.js";

const piAgentDir = createAgentDir({
	configFileName: "pi.json",
	defaultAgentDir: ".pi/agent",
	legacyTildeExpansion: true,
});

export const clearConfiguredPiAgentDir = piAgentDir.clearConfiguredAgentDir;
export const getPiConfigPath = piAgentDir.getConfigPath;
export const hasPiSetup = piAgentDir.hasSetup;
export const listPiAgentDirCandidates = piAgentDir.listAgentDirCandidates;
export const readConfiguredPiAgentDir = piAgentDir.readConfiguredAgentDir;
export const resolvePiAgentDir = piAgentDir.resolveAgentDir;
export const resolvePiExtensionsDir = piAgentDir.resolveExtensionsDir;
export const writeConfiguredPiAgentDir = piAgentDir.writeConfiguredAgentDir;

const PI_EXTENSION_PACKAGE = "@signet/pi-extension";
const PI_EXTENSION_ENTRY = "dist/signet-pi.mjs";
const PI_MANAGED_FILENAME = "signet-pi.js";
const PI_MANAGED_MARKER = "SIGNET_MANAGED_PI_EXTENSION";

function buildManagedPiExtensionContent(env: {
	readonly signetPath: string;
	readonly daemonUrl: string;
	readonly agentId: string;
	readonly apiKey?: string;
}): string {
	return buildManagedExtensionContent({
		bundle: EXTENSION_BUNDLE,
		marker: PI_MANAGED_MARKER,
		packageName: PI_EXTENSION_PACKAGE,
		entry: PI_EXTENSION_ENTRY,
		env,
	});
}

export class PiConnector extends BaseConnector {
	readonly name = "pi";
	readonly harnessId = "pi";

	getIconAsset(): string {
		return "pi.svg";
	}

	installHome(): string {
		return getPiConfigPath();
	}

	private getManagedExtensionPath(): string {
		return join(resolvePiExtensionsDir(), PI_MANAGED_FILENAME);
	}

	private getManagedCandidatePaths(): readonly string[] {
		return listPiAgentDirCandidates().map((agentDir) => managedExtensionFilePath(agentDir, PI_MANAGED_FILENAME));
	}

	getConfigPath(): string {
		return this.getManagedExtensionPath();
	}
	getConfigPaths(): readonly string[] {
		return this.getManagedCandidatePaths();
	}

	async install(basePath: string): Promise<InstallResult> {
		const auth = await resolveInstallApiKey();
		const filesWritten: string[] = [];
		const ledger = this.ledger(basePath || resolveSignetWorkspacePath());
		const agentDir = resolvePiAgentDir();
		const targetPath = managedExtensionFilePath(agentDir, PI_MANAGED_FILENAME);

		if (existsSync(targetPath) && !isManagedExtensionFile(targetPath, PI_MANAGED_MARKER)) {
			throw new Error(
				`Refusing to overwrite unmanaged pi extension at ${targetPath}. Move or remove it first, then rerun setup.`,
			);
		}

		for (const filePath of this.getManagedCandidatePaths()) {
			if (filePath === targetPath) continue;
			if (isManagedExtensionFile(filePath, PI_MANAGED_MARKER)) ledger.remove(filePath);
		}

		const managedContent = buildManagedPiExtensionContent({
			signetPath: basePath || resolveSignetWorkspacePath(),
			daemonUrl: resolveSignetDaemonUrl() || MANAGED_DAEMON_URL_DEFAULT,
			agentId: resolveSignetAgentId(),
			apiKey: auth.apiKey,
		});
		if (
			ledger.write(targetPath, managedContent, {
				mode: 0o600,
				signet: [PI_MANAGED_MARKER],
			})
		) {
			filesWritten.push(targetPath);
		}

		const configPath = getPiConfigPath();
		const previousConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
		writeConfiguredPiAgentDir(agentDir, process.env, (path, text) => {
			ledger.write(path, text);
		});
		const nextConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
		if (previousConfig !== nextConfig) {
			filesWritten.push(configPath);
		}

		return {
			success: true,
			message: filesWritten.length > 0 ? "pi extension installed successfully" : "pi extension already up to date",
			filesWritten,
			warnings: auth.warning ? [auth.warning] : [],
		};
	}

	protected async removeSignatures(): Promise<UninstallResult> {
		const filesRemoved: string[] = [];
		for (const path of this.getManagedCandidatePaths()) {
			if (removeManagedExtensionFile(path, PI_MANAGED_MARKER)) {
				filesRemoved.push(path);
			}
		}

		const configPath = getPiConfigPath();
		if (filesRemoved.length > 0 && existsSync(configPath)) {
			clearConfiguredPiAgentDir();
			if (!existsSync(configPath)) {
				filesRemoved.push(configPath);
			}
		}

		return { filesRemoved };
	}

	isInstalled(): boolean {
		return this.getManagedCandidatePaths().some((path) => isManagedExtensionFile(path, PI_MANAGED_MARKER));
	}
}
