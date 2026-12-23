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
import {
	clearConfiguredOhMyPiAgentDir,
	getOhMyPiConfigPath,
	listOhMyPiAgentDirCandidates,
	resolveOhMyPiAgentDir,
	resolveOhMyPiExtensionsDir,
	writeConfiguredOhMyPiAgentDir,
} from "./agent-dir.js";
import { expandHome } from "@signet/core";
import { EXTENSION_BUNDLE } from "./extension-bundle.js";

export {
	clearConfiguredOhMyPiAgentDir,
	getOhMyPiConfigPath,
	hasOhMyPiSetup,
	listOhMyPiAgentDirCandidates,
	readConfiguredOhMyPiAgentDir,
	resolveOhMyPiAgentDir,
	resolveOhMyPiExtensionsDir,
	writeConfiguredOhMyPiAgentDir,
} from "./agent-dir.js";

const OH_MY_PI_EXTENSION_PACKAGE = "@signet/oh-my-pi-extension";
const OH_MY_PI_EXTENSION_ENTRY = "dist/signet-oh-my-pi.mjs";
const OH_MY_PI_MANAGED_FILENAME = "signet-oh-my-pi.js";
const OH_MY_PI_LEGACY_MANAGED_FILENAME = "signet-oh-my-pi.mjs";
const OH_MY_PI_MANAGED_MARKER = "SIGNET_MANAGED_OH_MY_PI_EXTENSION";

function buildManagedOhMyPiExtensionContent(env: {
	readonly signetPath: string;
	readonly daemonUrl: string;
	readonly agentId: string;
	readonly apiKey?: string;
}): string {
	return buildManagedExtensionContent({
		bundle: EXTENSION_BUNDLE,
		marker: OH_MY_PI_MANAGED_MARKER,
		packageName: OH_MY_PI_EXTENSION_PACKAGE,
		entry: OH_MY_PI_EXTENSION_ENTRY,
		env,
	});
}

export class OhMyPiConnector extends BaseConnector {
	readonly name = "Oh My Pi";
	readonly harnessId = "oh-my-pi";

	getIconAsset(): string {
		return "oh-my-pi.svg";
	}

	installHome(): string {
		return getOhMyPiConfigPath();
	}

	private getManagedExtensionPath(): string {
		return join(resolveOhMyPiExtensionsDir(), OH_MY_PI_MANAGED_FILENAME);
	}

	private getManagedCandidatePaths(filename: string): readonly string[] {
		return listOhMyPiAgentDirCandidates().map((agentDir) => managedExtensionFilePath(agentDir, filename));
	}

	getConfigPath(): string {
		return this.getManagedExtensionPath();
	}
	getConfigPaths(): readonly string[] {
		return [
			...this.getManagedCandidatePaths(OH_MY_PI_MANAGED_FILENAME),
			...this.getManagedCandidatePaths(OH_MY_PI_LEGACY_MANAGED_FILENAME),
		];
	}

	async install(basePath: string): Promise<InstallResult> {
		const auth = await resolveInstallApiKey();
		const filesWritten: string[] = [];
		const expandedBasePath = expandHome(basePath || resolveSignetWorkspacePath());
		const strippedAgentsPath = this.stripLegacySignetBlock(expandedBasePath);
		if (strippedAgentsPath !== null) {
			filesWritten.push(strippedAgentsPath);
		}
		const ledger = this.ledger(expandedBasePath);
		const agentDir = resolveOhMyPiAgentDir();
		const targetPath = managedExtensionFilePath(agentDir, OH_MY_PI_MANAGED_FILENAME);
		const legacyPath = managedExtensionFilePath(agentDir, OH_MY_PI_LEGACY_MANAGED_FILENAME);

		if (existsSync(targetPath) && !isManagedExtensionFile(targetPath, OH_MY_PI_MANAGED_MARKER)) {
			throw new Error(
				`Refusing to overwrite unmanaged Oh My Pi extension at ${targetPath}. Move or remove it first, then rerun setup.`,
			);
		}

		for (const filePath of this.getManagedCandidatePaths(OH_MY_PI_MANAGED_FILENAME)) {
			if (filePath === targetPath) continue;
			if (isManagedExtensionFile(filePath, OH_MY_PI_MANAGED_MARKER)) ledger.remove(filePath);
		}
		for (const filePath of this.getManagedCandidatePaths(OH_MY_PI_LEGACY_MANAGED_FILENAME)) {
			if (filePath === legacyPath) continue;
			if (isManagedExtensionFile(filePath, OH_MY_PI_MANAGED_MARKER)) ledger.remove(filePath);
		}

		const managedContent = buildManagedOhMyPiExtensionContent({
			signetPath: expandedBasePath,
			daemonUrl: resolveSignetDaemonUrl() || MANAGED_DAEMON_URL_DEFAULT,
			agentId: resolveSignetAgentId(),
			apiKey: auth.apiKey,
		});
		if (
			ledger.write(targetPath, managedContent, {
				mode: 0o600,
				signet: [OH_MY_PI_MANAGED_MARKER],
			})
		) {
			filesWritten.push(targetPath);
		}

		if (isManagedExtensionFile(legacyPath, OH_MY_PI_MANAGED_MARKER)) ledger.remove(legacyPath);

		const configPath = getOhMyPiConfigPath();
		const previousConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
		writeConfiguredOhMyPiAgentDir(agentDir, process.env, (path, text) => {
			ledger.write(path, text);
		});
		const nextConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
		if (previousConfig !== nextConfig) {
			filesWritten.push(configPath);
		}

		return {
			success: true,
			message:
				filesWritten.length > 0 ? "Oh My Pi extension installed successfully" : "Oh My Pi extension already up to date",
			filesWritten,
			warnings: auth.warning ? [auth.warning] : [],
		};
	}

	protected async removeSignatures(): Promise<UninstallResult> {
		const filesRemoved: string[] = [];
		for (const path of [
			...this.getManagedCandidatePaths(OH_MY_PI_MANAGED_FILENAME),
			...this.getManagedCandidatePaths(OH_MY_PI_LEGACY_MANAGED_FILENAME),
		]) {
			if (removeManagedExtensionFile(path, OH_MY_PI_MANAGED_MARKER)) {
				filesRemoved.push(path);
			}
		}

		const configPath = getOhMyPiConfigPath();
		if (filesRemoved.length > 0 && existsSync(configPath)) {
			clearConfiguredOhMyPiAgentDir();
			if (!existsSync(configPath)) {
				filesRemoved.push(configPath);
			}
		}

		return { filesRemoved };
	}

	isInstalled(): boolean {
		return [
			...this.getManagedCandidatePaths(OH_MY_PI_MANAGED_FILENAME),
			...this.getManagedCandidatePaths(OH_MY_PI_LEGACY_MANAGED_FILENAME),
		].some((path) => isManagedExtensionFile(path, OH_MY_PI_MANAGED_MARKER));
	}
}
