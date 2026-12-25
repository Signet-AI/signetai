#!/usr/bin/env node

import { attemptAsync } from "@signet/core/attempt";
import { resolveWorkspaceLayout, spawnSyncHidden as spawnSync } from "@signet/core";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSignetCliCommand } from "@signet/connector-base";

import { OhMyPiConnector } from "@signet/connector-oh-my-pi";
import { OpenClawConnector } from "@signet/connector-openclaw";
import { PiConnector } from "@signet/connector-pi";
import {
	expandHome,
	getGlobalInstallCommand,
	loadConfiguredHarnesses,
	LOOPBACK_HOST,
	preflightWorkspace,
	readStaticIdentity,
	resolveGlobalPackagePath,
	resolvePrimaryPackageManager,
	syncWorkspaceSourceRepo,
	syncWorkspaceSourceRepoAsync,
} from "@signet/core";
import { detectExistingSetup } from "./lib/setup-detection.js";
import chalk from "chalk";
import { Command, CommanderError } from "commander";
import { confirm, isCancel } from "@clack/prompts";
import { onboardOrganizationHarnesses } from "./features/organization-onboarding.js";

import { registerBrowseCommand } from "./browse.js";
import { registerAccelerateCommands } from "./commands/accelerate.js";
import { registerAgentCommands } from "./commands/agent.js";
import { registerApiKeyCommands } from "./commands/api-key.js";
import { registerAppCommands, registerDefaultAction } from "./commands/app.js";
import { registerAuthCommands, reportCommandError } from "./commands/auth.js";
import { registerOrganizationCommands } from "./commands/organization.js";
import { registerRemoteCommands } from "./commands/remote.js";
import { convertWorkspace, registerOrganizationConvert } from "./commands/organization-convert.js";
import { registerOrganizationPassword } from "./commands/organization-password.js";
import { registerOrganizationEmail } from "./commands/organization-email.js";
import { SignetError } from "../../../libs/sdk/src/errors.js";
import { cliTarget, cliTransport, registerOrganizationTarget } from "./lib/organization-target.js";
import {
	organizationDashboard,
	organizationPause,
	organizationRestart,
	organizationStatus,
} from "./commands/organization-client.js";
import { organizationDoctor } from "./commands/organization-doctor.js";
import { organizationLogs } from "./commands/organization-logs.js";
import { registerConnectorCommands } from "./commands/connector.js";
import { registerContextCommands } from "./commands/context.js";
import { registerDaemonCommands } from "./commands/daemon.js";
import { registerDesktopCommands } from "./commands/desktop.js";
import { registerDreamCommands } from "./commands/dream.js";
import { registerGitCommands } from "./commands/git.js";
import { registerGraphiqCommands } from "./commands/graphiq.js";
import { createHookFetch } from "./lib/hook-transport.js";
import { registerHookCommands } from "./commands/hook.js";
import { registerKnowledgeCommands } from "./commands/knowledge.js";
import { registerMemoryCommands } from "./commands/memory.js";
import { registerOntologyCommands } from "./commands/ontology.js";
import { registerPortableCommands } from "./commands/portable.js";
import { registerRepairMigrationVerifyCommand } from "./commands/repair-migration-verify.js";
import { registerRepairQueueCommands } from "./commands/repair-queue.js";
import { registerRouteCommands } from "./commands/route.js";
import { registerSecretCommands } from "./commands/secret.js";
import { registerSessionCommands } from "./commands/session.js";
import { registerSkillCommands } from "./commands/skill.js";
import { registerSourcesCommands } from "./commands/sources.js";
import { registerTelemetryCommands } from "./commands/telemetry.js";
import { registerUpdateCommands } from "./commands/update.js";
import { registerVectorCommands } from "./commands/vector.js";
import { registerWorkspaceCommands } from "./commands/workspace.js";
import {
	doPause,
	doRestart,
	doResume,
	doStart,
	doStop,
	launchDashboard,
	migrateSchema,
	showLogs,
} from "./features/daemon.js";
import { buildDesktopFromSource, installDesktopFromSource } from "./features/desktop.js";
import { getStatusReport, showDoctor, showStatus } from "./features/health.js";
import { installNativeBinary, printNativeInstallResult } from "./features/native-install.js";
import { copyDirRecursive, syncBuiltinSkills, syncTemplates } from "./features/sync.js";
import { flushCliTelemetry, recordCommandInvoked } from "./features/telemetry.js";
import { signetBanner } from "./lib/banner.js";
import { registerCliPreAction } from "./lib/cli-pre-action.js";
import { createDaemonClient, readDaemonUrlConfig, requireRunningDaemon, saveDaemonLoginUrl } from "./lib/daemon.js";
import { createOfflineSecretApiCall, createSecretCommandApiCall } from "./lib/secrets.js";
import {
	checkForUpdates,
	getUpdateState,
	initUpdateSystem,
	runUpdate,
	setUpdateConfigOffline,
} from "../../../platform/daemon/src/runtime/update/system.js";
import { gitAddAndCommit, gitInit, isGitRepo } from "./lib/git.js";
import {
	acquireNativeSyncLock,
	embeddingProvider,
	hasNativeModelCache,
	isRecord,
	releaseNativeSyncLock,
} from "./lib/native-sync.js";
import {
	AGENTS_DIR,
	DEFAULT_PORT,
	formatUptime,
	getDaemonStatus,
	getReachableDaemonUrls,
	hasDaemonProcess,
	isDaemonRunning,
	isLaunchdDaemonLoaded,
	sleep,
	startDaemon,
	stopDaemon,
} from "./lib/runtime.js";
import { openOfflineCoreHost } from "./lib/offline-core.js";

const setupWizard = async (...args: Parameters<typeof import("./features/setup.js").setupWizard>) =>
	(await import("./features/setup.js")).setupWizard(...args);

const isDaemonEntrypoint = process.env.SIGNET_DAEMON_ENTRYPOINT === "1";
function getTemplatesDir() {
	if (process.env.SIGNET_TEMPLATES_DIR && existsSync(process.env.SIGNET_TEMPLATES_DIR)) {
		return process.env.SIGNET_TEMPLATES_DIR;
	}

	const devPath = join(__dirname, "..", "templates");
	const distPath = join(__dirname, "..", "..", "templates");

	if (existsSync(devPath)) return devPath;
	if (existsSync(distPath)) return distPath;

	return join(__dirname, "templates");
}
function getSkillsSourceDir() {
	if (process.env.SIGNET_SKILLS_SOURCE && existsSync(process.env.SIGNET_SKILLS_SOURCE)) {
		return process.env.SIGNET_SKILLS_SOURCE;
	}
	const devPath = join(__dirname, "..", "..", "..", "skills");
	const distPath = join(__dirname, "..", "skills");
	const distPath2 = join(__dirname, "..", "..", "skills");

	if (existsSync(devPath)) return devPath;
	if (existsSync(distPath)) return distPath;
	if (existsSync(distPath2)) return distPath2;
	return join(getTemplatesDir(), "skills");
}

async function configureHarnessHooks(
	harness: string,
	basePath: string,
	options?: {
		configureOpenClawWorkspace?: boolean;
		openclawRuntimePath?: "plugin" | "legacy";
	},
) {
	switch (harness) {
		case "claude-code": {
			const connector = new (await import("@signet/connector-claude-code")).ClaudeCodeConnector();
			await connector.install(basePath);
			break;
		}
		case "codex": {
			const connector = new (await import("@signet/connector-codex")).CodexConnector();
			const result = await connector.install(basePath);
			for (const warning of result.warnings ?? []) console.warn(chalk.yellow(`  ${warning}`));
			break;
		}
		case "kimi": {
			const connector = new (await import("@signet/connector-kimi")).KimiConnector();
			const result = await connector.install(basePath);
			if (!result.success) {
				console.warn(chalk.yellow(`  Warning: Kimi integration setup failed: ${result.message}`));
			}
			for (const warning of result.warnings ?? []) {
				console.warn(chalk.yellow(`  ${warning}`));
			}
			break;
		}
		case "muse-code": {
			const connector = new (await import("@signet/connector-muse-code")).MuseCodeConnector();
			const result = await connector.install(basePath);
			if (!result.success) {
				throw new Error(`Muse Code integration setup failed: ${result.message}`);
			}
			console.log(chalk.green(`  ✓ ${result.message}`));
			for (const w of result.warnings ?? []) {
				console.warn(chalk.yellow(`  ${w}`));
			}
			break;
		}
		case "opencode": {
			const connector = new (await import("@signet/connector-opencode")).OpenCodeConnector();
			const result = await connector.install(basePath);
			for (const warning of result.warnings ?? []) console.warn(chalk.yellow(`  ${warning}`));
			break;
		}
		case "forge": {
			const connector = new (await import("@signet/connector-forge")).ForgeConnector();
			const result = await connector.install(basePath);
			if (!result.success) {
				throw new Error(`ForgeCode integration setup failed: ${result.message}`);
			}
			console.log(chalk.green(`  ✓ ${result.message}`));
			for (const w of result.warnings ?? []) {
				console.warn(chalk.yellow(`  ${w}`));
			}
			break;
		}
		case "oh-my-pi": {
			const connector = new OhMyPiConnector();
			const result = await connector.install(basePath);
			for (const warning of result.warnings ?? []) console.warn(chalk.yellow(`  ${warning}`));
			break;
		}
		case "pi": {
			const connector = new PiConnector();
			const result = await connector.install(basePath);
			for (const warning of result.warnings ?? []) console.warn(chalk.yellow(`  ${warning}`));
			break;
		}
		case "openclaw": {
			const connector = new OpenClawConnector();
			const runtimePath = options?.openclawRuntimePath ?? connector.getConfiguredRuntimePath() ?? "plugin";
			await connector.install(basePath, {
				configureWorkspace: options?.configureOpenClawWorkspace ?? false,
				runtimePath,
			});
			if (runtimePath === "plugin") {
				const globalPkgPath = await ensureOpenClawPluginPackage(basePath);
				if (globalPkgPath) {
					const { patched: lPathPatched, warnings: lPathWarnings } = connector.patchLoadPaths(dirname(globalPkgPath));
					if (lPathPatched.length > 0) {
						console.log(
							chalk.green(
								`  ✓ OpenClaw config updated with plugins.load.paths/plugins.allow (${lPathPatched.length} file(s))`,
							),
						);
					} else if (lPathWarnings.length === 0) {
						console.log(
							chalk.dim(
								"  (no OpenClaw configs found to patch with load.paths; run 'signet setup' again after first OpenClaw launch)",
							),
						);
					}
				}
			}
			break;
		}
		case "hermes-agent": {
			const connector = new (await import("@signet/connector-hermes-agent")).HermesAgentConnector();
			const result = await connector.install(basePath);
			if (!result.success) {
				console.warn(chalk.yellow(`  Warning: Hermes Agent integration setup failed: ${result.message}`));
			} else {
				console.log(chalk.green(`  ✓ ${result.message}`));
				if (result.filesWritten.some((path) => path.includes(`${sep}plugins${sep}signet${sep}`))) {
					console.log(chalk.green("  ✓ Hermes user plugin refreshed"));
				}
				if (result.filesWritten.some((path) => path.includes(`${sep}plugins${sep}memory${sep}signet${sep}`))) {
					console.log(chalk.green("  ✓ Hermes repo plugin refreshed"));
				}
				if (
					(result.configsPatched ?? []).some((path) => path.endsWith("config.yaml") || path.endsWith("cli-config.yaml"))
				) {
					console.log(chalk.green("  ✓ Hermes memory.provider set to signet"));
				}
				if ((result.configsPatched ?? []).some((path) => path.endsWith(".env"))) {
					console.log(chalk.green("  ✓ Hermes Signet environment updated"));
				}
			}
			for (const w of result.warnings ?? []) {
				console.warn(chalk.yellow(`  ${w}`));
			}
			break;
		}
		case "gemini": {
			const connector = new (await import("@signet/connector-gemini")).GeminiConnector();
			const result = await connector.install(basePath);
			if (!result.success) {
				console.warn(chalk.yellow(`  Warning: Gemini CLI integration setup failed: ${result.message}`));
			}
			for (const w of result.warnings ?? []) {
				console.warn(chalk.yellow(`  ${w}`));
			}
			break;
		}
	}
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const OPENCLAW_PLUGIN_PACKAGE = "@signetai/signet-memory-openclaw";
const OPENCLAW_PLUGIN_SYNC_FILENAME = "openclaw-plugin-version";
const OPENCLAW_PLUGIN_RETRY_FILENAME = "openclaw-plugin-retry-at";
const OPENCLAW_PLUGIN_RETRY_DELAY_MS = 10 * 60_000;

function getVersionFromPackageJson(packageJsonPath: string): string | null {
	if (!existsSync(packageJsonPath)) {
		return null;
	}

	try {
		const raw = readFileSync(packageJsonPath, "utf8");
		const parsed = JSON.parse(raw) as { version?: unknown };
		return typeof parsed.version === "string" ? parsed.version : null;
	} catch {
		return null;
	}
}

function getCliVersion(): string {
	const envVersion = process.env.SIGNET_VERSION?.trim();
	if (envVersion) {
		return envVersion;
	}

	const candidates = [
		join(__dirname, "..", "package.json"),
		join(__dirname, "..", "..", "signetai", "package.json"),
		join(__dirname, "..", "..", "package.json"),
	];

	for (const candidate of candidates) {
		const version = getVersionFromPackageJson(candidate);
		if (version) {
			return version;
		}
	}

	if (process.env.SIGNET_DIR) {
		try {
			const version = readFileSync(join(process.env.SIGNET_DIR, "VERSION"), "utf8").trim();
			if (version) return version;
		} catch {}
	}

	return "0.0.0";
}

const program = new Command();
const VERSION = getCliVersion();

function signetLogo() {
	return `
  ${chalk.hex("#C9A227")("◈")} ${chalk.bold("signet")} ${chalk.dim(`v${VERSION}`)}
  ${chalk.dim("own your agent. bring it anywhere.")}
`;
}

function collectListOption(value: string, previous: string[]): string[] {
	const parts = value
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);

	return [...previous, ...parts];
}

function normalizeStringValue(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}

	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function extractPathOption(value: unknown): string | null {
	if (typeof value !== "object" || value === null) {
		return null;
	}

	const directPath = normalizeStringValue(Reflect.get(value, "path"));
	if (directPath) {
		return directPath;
	}

	const optsGetter = Reflect.get(value, "opts");
	if (typeof optsGetter === "function") {
		const optsValue = optsGetter();
		if (typeof optsValue === "object" && optsValue !== null) {
			return normalizeStringValue(Reflect.get(optsValue, "path"));
		}
	}

	return null;
}

function normalizeChoice<T extends string>(value: unknown, allowed: readonly T[]): T | null {
	const normalized = normalizeStringValue(value);
	if (!normalized) {
		return null;
	}

	for (const candidate of allowed) {
		if (candidate === normalized) {
			return candidate;
		}
	}

	return null;
}

function parseNumericValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}

	if (typeof value === "string") {
		const parsed = Number.parseFloat(value);
		return Number.isFinite(parsed) ? parsed : null;
	}

	return null;
}

function parseIntegerValue(value: unknown): number | null {
	const parsed = parseNumericValue(value);
	if (parsed === null) {
		return null;
	}

	return Number.isInteger(parsed) ? parsed : Math.trunc(parsed);
}

function parseSearchBalanceValue(value: unknown): number | null {
	const parsed = parseNumericValue(value);
	if (parsed === null || parsed < 0 || parsed > 1) {
		return null;
	}

	return parsed;
}

function normalizeAgentPath(pathValue: string): string {
	return resolvePath(expandHome(pathValue.trim()));
}

function getOpenClawPluginSyncPath(basePath: string): string {
	return join(resolveWorkspaceLayout(basePath).runtime, OPENCLAW_PLUGIN_SYNC_FILENAME);
}

function readOpenClawPluginSyncVersion(basePath: string): string | null {
	const syncPath = getOpenClawPluginSyncPath(basePath);
	if (!existsSync(syncPath)) {
		return null;
	}

	try {
		return readFileSync(syncPath, "utf-8").trim() || null;
	} catch {
		return null;
	}
}

function writeOpenClawPluginSyncVersion(basePath: string, version: string): void {
	const syncPath = getOpenClawPluginSyncPath(basePath);
	mkdirSync(dirname(syncPath), { recursive: true });
	writeFileSync(syncPath, `${version}\n`);
}

function openClawPluginRetryPath(basePath: string): string {
	return join(resolveWorkspaceLayout(basePath).runtime, OPENCLAW_PLUGIN_RETRY_FILENAME);
}

function readOpenClawPluginRetryAt(basePath: string): number | null {
	const path = openClawPluginRetryPath(basePath);
	if (!existsSync(path)) {
		return null;
	}

	try {
		const raw = readFileSync(path, "utf-8").trim();
		const parsed = Number.parseInt(raw, 10);
		return Number.isInteger(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function writeOpenClawPluginRetryAt(basePath: string): void {
	try {
		const path = openClawPluginRetryPath(basePath);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${Date.now()}\n`);
	} catch {}
}

function clearOpenClawPluginRetryAt(basePath: string): void {
	try {
		rmSync(openClawPluginRetryPath(basePath), { force: true });
	} catch {}
}

function shouldSkipOpenClawPluginRefresh(basePath: string): boolean {
	const last = readOpenClawPluginRetryAt(basePath);
	if (last === null) {
		return false;
	}

	return Date.now() - last < OPENCLAW_PLUGIN_RETRY_DELAY_MS;
}

function hasOpenClawPluginRuntime(path: string): boolean {
	return existsSync(join(path, "dist", "index.js"));
}

async function syncNativeEmbeddingModel(basePath: string): Promise<{
	readonly status: "updated" | "current" | "skipped" | "error";
	readonly message: string;
}> {
	const provider = embeddingProvider(basePath);
	if (provider !== "native") {
		return {
			status: "skipped",
			message: `embedding provider is '${provider}'`,
		};
	}

	const lock = await acquireNativeSyncLock(basePath);
	if (lock === null) {
		return {
			status: "error",
			message: "another sync is currently warming native embeddings",
		};
	}

	const hadCache = hasNativeModelCache(basePath);
	let started = false;
	let blocked = false;
	let result: {
		readonly status: "updated" | "current" | "skipped" | "error";
		readonly message: string;
	} = {
		status: "error",
		message: "daemon unreachable",
	};

	try {
		const running = await isDaemonRunning();
		if (!running) {
			const ok = await startDaemon(basePath);
			if (!ok) {
				result = {
					status: "error",
					message: "daemon is required to warm native embeddings (failed to start)",
				};
				blocked = true;
			} else {
				started = true;
			}
		}

		if (!blocked) {
			const urls = await getReachableDaemonUrls();
			let url: string | undefined;
			for (const candidate of urls) {
				try {
					const statusRes = await fetch(`${candidate}/api/status`, {
						signal: AbortSignal.timeout(3000),
					});
					if (statusRes.ok) {
						const statusBody: unknown = await statusRes.json();
						if (isRecord(statusBody) && (statusBody.agentsDir as string) === basePath) {
							url = candidate;
							break;
						}
					}
				} catch {}
			}
			if (!url) {
				result = {
					status: "error",
					message: "daemon reachable URL not found",
				};
			} else {
				const res = await fetch(`${url}/api/embeddings/status`, {
					method: "GET",
					signal: AbortSignal.timeout(10 * 60_000),
				});
				if (!res.ok) {
					result = {
						status: "error",
						message: `warmup request failed (HTTP ${res.status})`,
					};
				} else {
					const body: unknown = await res.json();
					if (!isRecord(body)) {
						result = {
							status: "error",
							message: "warmup response had invalid shape",
						};
					} else {
						const active = typeof body.provider === "string" ? body.provider : "unknown";
						const available = body.available === true;
						const err = typeof body.error === "string" ? body.error : null;
						const reported = body.modelCached === true;
						if (active !== "native") {
							result = {
								status: "skipped",
								message: `daemon embedding provider is '${active}'`,
							};
						} else if (!available) {
							result = {
								status: "error",
								message: err ?? "native provider unavailable",
							};
						} else if (err?.toLowerCase().includes("fallback")) {
							result = {
								status: "error",
								message: err,
							};
						} else {
							const hasCache = hasNativeModelCache(basePath);
							const ready = reported || hasCache;
							if (!ready) {
								result = {
									status: "error",
									message: "native provider responded but model cache was not detected",
								};
							} else {
								result = {
									status: !hadCache && hasCache ? "updated" : "current",
									message: hasCache
										? "nomic-ai/nomic-embed-text-v1.5"
										: "nomic-ai/nomic-embed-text-v1.5 (runtime cache)",
								};
							}
						}
					}
				}
			}
		}
	} catch (err) {
		result = {
			status: "error",
			message: err instanceof Error ? `warmup failed (${err.message})` : "warmup failed",
		};
	} finally {
		if (started) {
			const stopped = await stopDaemon(basePath);
			if (!stopped && result.status !== "error") {
				result = {
					status: "error",
					message: "native model warmed but daemon could not be stopped cleanly",
				};
			}
		}
		releaseNativeSyncLock(lock);
	}

	return result;
}

async function ensureOpenClawPluginPackage(
	basePath: string,
	options: { force?: boolean; silent?: boolean } = {},
): Promise<string | undefined> {
	const connector = new OpenClawConnector();
	if (connector.getConfiguredRuntimePath() !== "plugin") {
		return undefined;
	}

	const packageManager = resolvePrimaryPackageManager({
		agentsDir: basePath,
		env: process.env,
	});

	if (!options.force && readOpenClawPluginSyncVersion(basePath) === VERSION) {
		const cachedPath = resolveGlobalPackagePath(packageManager.family, OPENCLAW_PLUGIN_PACKAGE);
		if (cachedPath) {
			if (!hasOpenClawPluginRuntime(cachedPath)) {
				if (!options.silent) {
					console.log(
						chalk.yellow(
							`  Warning: cached ${OPENCLAW_PLUGIN_PACKAGE}@${VERSION} is missing dist/index.js; retrying install.`,
						),
					);
				}
			} else {
				clearOpenClawPluginRetryAt(basePath);
				ensureOpenClawExtensionSymlink(cachedPath, options.silent);
				return cachedPath;
			}
		}
		if (!cachedPath && !options.silent) {
			console.log(chalk.yellow(`  Warning: cached ${OPENCLAW_PLUGIN_PACKAGE} not found on disk; retrying install.`));
		}
	}

	if (!options.force && shouldSkipOpenClawPluginRefresh(basePath)) {
		return undefined;
	}

	const installCommand = getGlobalInstallCommand(packageManager.family, `${OPENCLAW_PLUGIN_PACKAGE}@${VERSION}`);

	const result = spawnSync(installCommand.command, installCommand.args, {
		stdio: options.silent ? "pipe" : "inherit",
		timeout: 120_000,
		cwd: tmpdir(),
		env: process.env,
	});

	if (result.status !== 0) {
		writeOpenClawPluginRetryAt(basePath);
		if (!options.silent) {
			console.log(chalk.yellow(`  Warning: failed to refresh ${OPENCLAW_PLUGIN_PACKAGE}@${VERSION}`));
		}
		return undefined;
	}
	const globalPath = resolveGlobalPackagePath(packageManager.family, OPENCLAW_PLUGIN_PACKAGE);
	if (!globalPath) {
		writeOpenClawPluginRetryAt(basePath);
		if (!options.silent) {
			console.log(
				chalk.yellow(
					`  Warning: could not resolve global path for ${OPENCLAW_PLUGIN_PACKAGE} after install; plugin discovery may be incomplete. Run 'signet setup' again if needed.`,
				),
			);
		}
		return undefined;
	}
	if (!hasOpenClawPluginRuntime(globalPath)) {
		writeOpenClawPluginRetryAt(basePath);
		if (!options.silent) {
			console.log(
				chalk.yellow(
					`  Warning: installed ${OPENCLAW_PLUGIN_PACKAGE}@${VERSION} is missing dist/index.js; this usually means the published package was not built before publish.`,
				),
			);
		}
		return undefined;
	}

	writeOpenClawPluginSyncVersion(basePath, VERSION);
	clearOpenClawPluginRetryAt(basePath);
	if (!options.silent) {
		console.log(chalk.green(`  ✓ OpenClaw plugin refreshed (${OPENCLAW_PLUGIN_PACKAGE}@${VERSION})`));
	}

	ensureOpenClawExtensionSymlink(globalPath, options.silent);
	return globalPath;
}
function ensureOpenClawExtensionSymlink(globalPath: string, silent?: boolean): void {
	const stateDirCandidates: string[] = [];
	if (process.env.OPENCLAW_STATE_DIR) {
		stateDirCandidates.push(normalizeAgentPath(process.env.OPENCLAW_STATE_DIR));
	}
	if (process.env.CLAWDBOT_STATE_DIR) {
		stateDirCandidates.push(normalizeAgentPath(process.env.CLAWDBOT_STATE_DIR));
	}
	if (process.env.OPENCLAW_STATE_HOME) {
		stateDirCandidates.push(normalizeAgentPath(process.env.OPENCLAW_STATE_HOME));
	}
	const home = homedir();
	for (const name of [".openclaw", ".clawdbot", ".moldbot", ".moltbot"]) {
		const candidate = join(home, name);
		if (existsSync(candidate)) {
			stateDirCandidates.push(candidate);
		}
	}
	if (stateDirCandidates.length === 0) {
		stateDirCandidates.push(join(home, ".openclaw"));
	}
	for (const stateDir of [...new Set(stateDirCandidates)]) {
		createExtensionSymlink(stateDir, globalPath, silent);
	}
}

function createExtensionSymlink(stateDir: string, globalPath: string, silent?: boolean): void {
	const extensionsDir = join(stateDir, "extensions");
	const symlinkPath = join(extensionsDir, "signet-memory-openclaw");

	try {
		mkdirSync(extensionsDir, { recursive: true });
	} catch (err) {
		if (!silent) {
			console.log(chalk.yellow(`  Warning: could not prepare OpenClaw extensions dir at ${extensionsDir}: ${err}`));
		}
		return;
	}
	try {
		const stat = lstatSync(symlinkPath);
		if (stat.isSymbolicLink()) {
			const currentTarget = readlinkSync(symlinkPath);
			if (currentTarget === globalPath) {
				return;
			}
			try {
				rmSync(symlinkPath, { force: true });
			} catch (rmErr) {
				if (!silent) {
					console.log(chalk.yellow(`  Warning: could not remove stale symlink at ${symlinkPath}: ${rmErr}`));
				}
				return;
			}
		} else {
			if (!silent) {
				console.log(
					chalk.yellow(
						`  Warning: existing non-symlink at ${symlinkPath}; leaving it in place. Remove it manually to enable the Signet-managed symlink.`,
					),
				);
			}
			return;
		}
	} catch {}

	try {
		symlinkSync(globalPath, symlinkPath, process.platform === "win32" ? "junction" : "dir");
		if (!silent) {
			console.log(chalk.green("  ✓ OpenClaw extension symlink created"));
		}
	} catch (err) {
		if (!silent) {
			console.log(chalk.yellow(`  Warning: could not create extension symlink: ${err}`));
		}
	}
}

program.name("signet").version(VERSION);
program.showHelpAfterError();
program.exitOverride();
program.configureOutput({
	writeErr: (value) => {
		if (!process.argv.includes("--json")) process.stderr.write(value);
	},
});
program.addHelpText(
	"after",
	`
Examples:
  signet setup
    Create or migrate a Signet workspace.
  signet status
    Show install, daemon, and memory status.
  signet doctor
    Run local health checks and suggest fixes.
  signet daemon start
    Start the daemon explicitly.
  signet remember "Nicholai prefers command-first CLIs"
    Save a memory from the terminal.
  signet recall "cli preferences" --json
    Search memories with machine-readable output.
`,
);

registerOrganizationTarget(program, { configUrl: readDaemonUrlConfig(AGENTS_DIR) });
registerOrganizationCommands(program, {
	configUrl: readDaemonUrlConfig(AGENTS_DIR),
	fetchStream: (path, opts) => fetchDaemonStream(path, opts),
});
registerOrganizationConvert(program);
registerOrganizationPassword(program);
registerOrganizationEmail(program, { configUrl: readDaemonUrlConfig(AGENTS_DIR) });
registerCliPreAction(program, {
	agentsDir: AGENTS_DIR,
	version: VERSION,
	recordCommandInvoked,
	flushCliTelemetry,
	ensureOpenClawPluginPackage,
});

const healthDeps = {
	agentsDir: AGENTS_DIR,
	defaultPort: DEFAULT_PORT,
	detectExistingSetup,
	extractPathOption,
	formatUptime,
	getDaemonStatus,
	fetchProtection: async (client: ReturnType<typeof createDaemonClient>): Promise<unknown | null> => {
		const result = await client.fetchDaemonResult<unknown>("/api/protection");
		if (!result.ok) throw new Error(result.status === 401 || result.status === 403 ? "auth" : result.reason);
		return result.data;
	},
	normalizeAgentPath,
	parseIntegerValue,
	signetLogo,
};

const showTargetStatus = async (options: { path?: string; json?: boolean }): Promise<void> => {
	const remote = cliTransport();
	if (remote) return organizationStatus(remote, options.json);
	const selected = await attemptAsync(async () => {
		const client = createDaemonClient(DEFAULT_PORT, options.path ?? AGENTS_DIR);
		const mode = await client.fetchDaemonResult<{ mode: string }>("/api/mode");
		return { client, mode };
	});
	if (!selected) return showStatus(options, healthDeps);
	const { client, mode } = selected;
	if (mode.ok && mode.data.mode === "team") {
		const health = await client.fetchDaemonResult("/health");
		if (!health.ok) throw new Error(health.error ?? "Host status unavailable");
		if (!options.json) console.log(`Signet organization host\nTransport: ${client.transport}`);
		console.log(
			JSON.stringify({ transport: client.transport, daemon: health.data }, null, options.json ? undefined : 2),
		);
		return;
	}
	if (!mode.ok && mode.reason === "http" && (mode.status === 401 || mode.status === 403))
		throw new Error("Organization host status requires the private socket or a signed-in remote target");
	return showStatus(options, { ...healthDeps, daemonClient: client });
};
const setTargetPause = async (paused: boolean, options?: { path?: string; json?: boolean }): Promise<void> => {
	const remote = cliTransport();
	if (remote) return organizationPause(remote, paused, options?.json);
	return (paused ? doPause : doResume)(options ?? {}, daemonDeps);
};
const showTargetDashboard = async (options: { path?: string }): Promise<void> => {
	const remote = cliTransport();
	const target = cliTarget();
	if (remote && target)
		return organizationDashboard(
			remote,
			target.url,
			program.opts().nonInteractive === true,
			(await import("open")).default,
		);
	return launchDashboard(options, daemonDeps);
};

const runSyncTemplates = (basePath = AGENTS_DIR): Promise<void> => {
	resolveSignetCliCommand();
	return syncTemplates({
		agentsDir: basePath,
		configureHarnessHooks,
		getSkillsSourceDir,
		getTemplatesDir,
		signetLogo,
		syncBuiltinSkills,
		syncNativeEmbeddingModel,
		syncWorkspaceSourceRepo: syncWorkspaceSourceRepoAsync,
	});
};

const daemonDeps = {
	agentsDir: AGENTS_DIR,
	defaultPort: DEFAULT_PORT,
	extractPathOption,
	getDaemonStatus,
	hasDaemonProcess,
	isDaemonRunning,
	isLaunchdDaemonLoaded: (agentsDir = AGENTS_DIR) => Promise.resolve(isLaunchdDaemonLoaded(agentsDir)),
	normalizeAgentPath,
	signetLogo,
	sleep,
	startDaemon,
	setupUnconfiguredWorkspace: async (agentsDir: string) => {
		const workspace = preflightWorkspace();
		if (workspace.path !== agentsDir) return false;
		const existing = detectExistingSetup(agentsDir);
		if (
			workspace.status !== "fresh" &&
			!(workspace.status === "incomplete" && existing.agentsDir && !existing.agentYaml && !existing.configYaml)
		)
			return false;
		if (!process.stdin.isTTY) {
			throw new Error(
				`No Signet workspace is configured at ${agentsDir}. Run 'signet setup' in an interactive terminal.`,
			);
		}
		await setupWizard({ path: agentsDir }, setupDeps);
		return true;
	},
	stopDaemon,
	syncTemplates: runSyncTemplates,
	daemonTarget: (agentsDir: string) => createDaemonClient(DEFAULT_PORT, agentsDir),
};

const setupDeps: import("./features/setup-types.js").SetupDeps = {
	AGENTS_DIR,
	DEFAULT_PORT,
	configureHarnessHooks,
	copyDirRecursive,
	detectExistingSetup,
	getSkillsSourceDir,
	getTemplatesDir,
	gitAddAndCommit,
	gitInit,
	importFromGitHub: async (basePath) =>
		(await import("./features/import.js")).importFromGitHub(basePath, {
			copyDirRecursive,
			gitAddAndCommit,
			isGitRepo,
		}),
	isDaemonRunning,
	isGitRepo,
	launchDashboard: (options) => showTargetDashboard(options),
	normalizeAgentPath,
	normalizeChoice,
	normalizeStringValue,
	parseIntegerValue,
	parseSearchBalanceValue,
	showStatus: (statusOptions) => showStatus(statusOptions, healthDeps),
	signetLogo,
	signetBanner: () => signetBanner({ version: VERSION }),
	startDaemon,
	syncBuiltinSkills,
	syncNativeEmbeddingModel,
	loadConfiguredHarnesses,
};

registerAppCommands(program, {
	collectListOption,
	configureAgent: () => setupWizard({}, setupDeps),
	installNative: async (options) => {
		const result = installNativeBinary(options);
		printNativeInstallResult(result, options.json);
		if (await isDaemonRunning()) {
			const rebound = await startDaemon(AGENTS_DIR, "compiled", result.target);
			if (!rebound) {
				console.error("Signet binary installed, but the running daemon could not be switched to it.");
			}
		}
	},
	launchDashboard: (options) => showTargetDashboard(options),
	migrateSchema: (options) => migrateSchema(options, daemonDeps),
	setupWizard: (options) => setupWizard(options, setupDeps),
	showDoctor: (options) => {
		const transport = cliTransport();
		const target = cliTarget();
		return transport && target
			? organizationDoctor(transport, target.url, options.json)
			: showDoctor(options, healthDeps);
	},
	showStatus: (options) => showTargetStatus(options),
	syncTemplates: () => runSyncTemplates(),
});

registerTelemetryCommands(program, { AGENTS_DIR, normalizeAgentPath });

registerDesktopCommands(program, {
	buildDesktopFromSource,
	installDesktopFromSource,
});

registerDaemonCommands(program, {
	doPause: (options) => setTargetPause(true, options),
	doRestart: (options) => {
		const transport = cliTransport();
		return transport ? organizationRestart(transport, options ?? {}) : doRestart(options ?? {}, daemonDeps);
	},
	doResume: (options) => setTargetPause(false, options),
	doStart: (options) => doStart(options, daemonDeps),
	doStop: (options) => doStop(options, daemonDeps),
	showLogs: async (options) => {
		if (cliTransport()) return organizationLogs(fetchDaemonStream, options);
		if (options.json) throw new Error("JSON log output requires an organization target");
		return showLogs(options, daemonDeps);
	},
	showStatus: (options) => showTargetStatus(options),
});

registerAuthCommands(program, {
	configUrl: readDaemonUrlConfig(AGENTS_DIR),
	saveUrl: (url) => saveDaemonLoginUrl(url),
	afterLogin: (context) =>
		onboardOrganizationHarnesses(context, {
			agentsDir: AGENTS_DIR,
			interactive: process.stdin.isTTY === true,
			print: console.log,
			confirm: async (message) => {
				const value = await confirm({ message, initialValue: false });
				if (isCancel(value))
					throw new Error("Connection cancelled; login was kept and no further harnesses were changed");
				return value;
			},
		}),
});
registerRemoteCommands(program, {
	convert: async (options) => {
		await convertWorkspace(options);
	},
});
registerConnectorCommands(program, {
	configUrl: readDaemonUrlConfig(AGENTS_DIR),
	agentsDir: AGENTS_DIR,
});

async function requireDaemon(): Promise<void> {
	await requireRunningDaemon(isDaemonRunning);
}

const { fetchFromDaemon, fetchDaemonResult, fetchDaemonStream, fetchDaemonRaw, secretApiCall } = createDaemonClient(
	DEFAULT_PORT,
	AGENTS_DIR,
);
registerGraphiqCommands(program, { agentsDir: AGENTS_DIR, fetchFromDaemon });
const offlineSecretApiCall = createOfflineSecretApiCall();
const secretCommandApiCall = createSecretCommandApiCall({
	daemonApiCall: secretApiCall,
	offlineApiCall: offlineSecretApiCall,
	isDaemonRunning,
	agentsDir: AGENTS_DIR,
});
const SKILLS_DIR = join(AGENTS_DIR, "skills");

const repair = registerRepairQueueCommands(program, {
	baseUrl: `http://${LOOPBACK_HOST}:${DEFAULT_PORT}`,
	apiCall: secretApiCall,
});
registerRepairMigrationVerifyCommand(repair, fetchDaemonResult, async (request) => {
	if (cliTarget()?.remote === true) throw new SignetError("Could not reach Signet daemon", "daemon_unavailable");
	const { verifyParkedMigrationOffline } = await import("./lib/offline-migration-verify.js");
	return await verifyParkedMigrationOffline(AGENTS_DIR, request);
});

registerSecretCommands(program, {
	requireDaemon: async () => {},
	secretApiCall: secretCommandApiCall,
});

registerApiKeyCommands(program, {
	requireDaemon,
	apiCall: secretApiCall,
});

registerSkillCommands(program, {
	AGENTS_DIR,
	SKILLS_DIR,
	fetchFromDaemon,
	isDaemonRunning,
});

registerSourcesCommands(program, {
	agentsDir: AGENTS_DIR,
	secretApiCall,
	fetchDaemonResult,
	fetchDaemonRaw,
});

registerMemoryCommands(program, {
	requireDaemon,
	secretApiCall,
});

registerKnowledgeCommands(program, {
	requireDaemon,
	secretApiCall,
});

registerOntologyCommands(program, {
	requireDaemon,
	secretApiCall,
});

registerAgentCommands(program, {
	AGENTS_DIR,
	fetchFromDaemon,
});

registerRouteCommands(program, {
	AGENTS_DIR,
	fetchFromDaemon,
	secretApiCall,
});

registerContextCommands(program, {
	AGENTS_DIR,
	secretApiCall,
});

registerPortableCommands(program, {
	openOfflineCoreHost,
	AGENTS_DIR,
	fetchDaemonStream,
	daemonOwnsWorkspace: async (agentsDir) => (await isDaemonRunning()) || (await hasDaemonProcess(agentsDir)),
});

registerWorkspaceCommands(program, {
	signetLogo,
});

registerHookCommands(program, {
	createHookFetch,
	AGENTS_DIR,
	fetchDaemonResult,
	readStaticIdentity,
});

const MIN_AUTO_UPDATE_INTERVAL = 300;
const MAX_AUTO_UPDATE_INTERVAL = 604800;
initUpdateSystem(VERSION, AGENTS_DIR);
const offlineUpdate = {
	request: async <T>(path: string, opts?: RequestInit): Promise<T | null> => {
		if (path.startsWith("/api/update/check")) return (await checkForUpdates()) as T;
		if (path === "/api/update/run" && opts?.method === "POST") {
			const body = JSON.parse(String(opts.body ?? "{}")) as { targetVersion?: string };
			return (await runUpdate(body.targetVersion)) as T;
		}
		if (path === "/api/update/config") {
			if (opts?.method === "POST") {
				const body = JSON.parse(String(opts.body ?? "{}")) as {
					autoInstall?: boolean;
					checkInterval?: number;
					channel?: "stable" | "nightly";
				};
				const result = setUpdateConfigOffline(body);
				return { success: true, ...result } as T;
			}
			const state = getUpdateState();
			return {
				autoInstall: state.config.autoInstall,
				checkInterval: state.config.checkInterval,
				channel: state.config.channel,
				updateInProgress: state.checkInProgress || state.installInProgress,
				pendingRestartVersion: state.pendingRestartVersion ?? undefined,
				lastAutoUpdateAt: state.lastAutoUpdateAt?.toISOString(),
				lastAutoUpdateError: state.lastAutoUpdateError ?? undefined,
			} as T;
		}
		return null;
	},
};

registerUpdateCommands(program, {
	AGENTS_DIR,
	MAX_AUTO_UPDATE_INTERVAL,
	MIN_AUTO_UPDATE_INTERVAL,
	configureHarnessHooks,
	fetchFromDaemon,
	getSkillsSourceDir,
	getTemplatesDir,
	isOpenClawInstalled: () => new OpenClawConnector().isInstalled(),
	isOhMyPiInstalled: () => new OhMyPiConnector().isInstalled(),
	isPiInstalled: () => new PiConnector().isInstalled(),
	offline: offlineUpdate,
	syncBuiltinSkills,
	syncWorkspaceSourceRepo,
});

registerGitCommands(program, {
	agentsDir: AGENTS_DIR,
	fetchFromDaemon,
});

registerVectorCommands(program, {
	AGENTS_DIR,
	signetLogo,
	daemonOwnsWorkspace: async (agentsDir) => (await isDaemonRunning()) || (await hasDaemonProcess(agentsDir)),
});

registerAccelerateCommands(program, {
	AGENTS_DIR,
	fetchFromDaemon,
});

registerSessionCommands(program, {
	fetchFromDaemon,
});

registerDreamCommands(program, {
	fetchFromDaemon,
	fetchDaemonResult,
	fetchDaemonStream,
});

registerBrowseCommand(program);
registerDefaultAction(program, {
	agentsDir: AGENTS_DIR,
	defaultPort: DEFAULT_PORT,
	getStatusReport,
	statusDeps: healthDeps,
	signetBanner: () => signetBanner({ version: VERSION }),
});

if (isDaemonEntrypoint) {
	await import("../../../platform/daemon/src/daemon.js");
} else {
	try {
		await program.parseAsync();
	} catch (error) {
		if (error instanceof CommanderError) {
			process.exitCode = error.exitCode;
			if (error.exitCode !== 0 && process.argv.includes("--json")) reportCommandError(error, true);
		} else reportCommandError(error, process.argv.includes("--json"));
	}
}
