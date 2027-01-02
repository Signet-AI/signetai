#!/usr/bin/env node

import { attempt, attemptAsync } from "@signet/core/attempt";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
	connectHarness,
	connectedHarnesses,
	connectorRegistryKey,
	recordConnection,
	resolveSignetCliCommand,
} from "@signet/connector-base";
import {
	SUPPORTED_HARNESSES,
	createHarnessConnector,
	detectHarnesses,
} from "../../../platform/daemon/src/harness/install/registry.js";

import { OpenClawConnector, ensureOpenClawPluginPackage } from "@signet/connector-openclaw";
import {
	expandHome,
	LOOPBACK_HOST,
	preflightWorkspace,
	readStaticIdentity,
	syncWorkspaceSourceRepo,
	syncWorkspaceSourceRepoAsync,
} from "@signet/core";
import { requireWorkspaceDaemon } from "./lib/selected-daemon.js";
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
import {
	cliSelection,
	cliTarget,
	cliTransport,
	cliWorkspace,
	registerOrganizationTarget,
} from "./lib/organization-target.js";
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
import { registerRepairBackgroundSessionsCommand } from "./commands/repair-background-sessions.js";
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
import {
	createDaemonClient,
	type DaemonClient,
	daemonError,
	daemonRequestFailure,
	readDaemonUrlConfig,
	saveDaemonLoginUrl,
} from "./lib/daemon.js";
import { describeNetwork, reportedNetwork } from "./lib/network-report.js";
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
import { checkDaemonLaunch, resolveDaemonLaunchSpec } from "./lib/daemon-launch-spec.js";
import {
	AGENTS_DIR,
	DEFAULT_PORT,
	formatUptime,
	getDaemonStatus,
	getReachableDaemonUrls,
	hasDaemonProcess,
	isDaemonRunning,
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

function listConnectedHarnesses(): Promise<readonly string[]> {
	return connectedHarnesses(SUPPORTED_HARNESSES, (harness) => createHarnessConnector(harness, { version: VERSION }));
}

async function configureHarnessHooks(
	harness: string,
	basePath: string,
	options?: {
		configureOpenClawWorkspace?: boolean;
		openclawRuntimePath?: "plugin" | "legacy";
	},
): Promise<void> {
	const connector = await createHarnessConnector(harness, {
		version: VERSION,
		openclaw: {
			configureWorkspace: options?.configureOpenClawWorkspace ?? false,
			runtimePath: options?.openclawRuntimePath,
		},
	});
	if (!connector) throw new Error(`Unsupported harness: ${harness}`);
	const result = await connectHarness(
		connector,
		basePath,
		() => connector.install(basePath),
		() => recordConnection(connectorRegistryKey(harness)),
	);
	console.log(chalk.green(`  ✓ ${result.message}`));
	for (const warning of result.warnings ?? []) console.warn(chalk.yellow(`  ${warning}`));
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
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

function normalizeAgentPath(pathValue: string): string {
	return resolvePath(expandHome(pathValue.trim()));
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
			if ("reason" in stopped && result.status !== "error") {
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

const daemonTarget = (): DaemonClient => createDaemonClient(cliSelection());
const fetchFromDaemon: DaemonClient["fetchFromDaemon"] = (path, opts) => daemonTarget().fetchFromDaemon(path, opts);
const fetchDaemonResult: DaemonClient["fetchDaemonResult"] = (path, opts) =>
	daemonTarget().fetchDaemonResult(path, opts);
const fetchDaemonStream: DaemonClient["fetchDaemonStream"] = (path, opts) =>
	daemonTarget().fetchDaemonStream(path, opts);
const secretApiCall: DaemonClient["secretApiCall"] = (...request) => daemonTarget().secretApiCall(...request);
const apiCall: DaemonClient["apiCall"] = (...request) => daemonTarget().apiCall(...request);
const onOrganization = (work: Promise<void>): Promise<void> =>
	work.catch((error: unknown) => {
		throw daemonError(error, cliSelection().target.url);
	});

registerOrganizationTarget(program);
registerOrganizationCommands(program, { fetchStream: fetchDaemonStream });
registerOrganizationConvert(program);
registerOrganizationPassword(program);
registerOrganizationEmail(program);
registerCliPreAction(program, {
	agentsDir: AGENTS_DIR,
	version: VERSION,
	recordCommandInvoked,
	flushCliTelemetry,
	ensureOpenClawPluginPackage: async (agentsDir, options) =>
		new OpenClawConnector().getConfiguredRuntimePath() === "plugin"
			? ensureOpenClawPluginPackage(agentsDir, VERSION, options)
			: undefined,
});

const healthDeps = {
	agentsDir: AGENTS_DIR,
	daemonTarget,
	detectExistingSetup,
	extractPathOption,
	formatUptime,
	getDaemonStatus,
	fetchProtection: async (client: DaemonClient): Promise<unknown | null> => {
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
	if (remote) return onOrganization(organizationStatus(remote, options.json));
	const selection = attempt(cliSelection);
	const namedTarget = selection?.local === false;
	const local = () => showStatus(options, { ...healthDeps, namedTarget });
	if (!selection) return local();
	const client = createDaemonClient(selection);
	const mode = await client.fetchDaemonResult<{ mode?: string }>("/api/mode").catch((error: unknown) => {
		if (namedTarget) throw error;
		return null;
	});
	if (!mode) return local();
	if (mode.ok && mode.data.mode === "team") {
		const { data: health } = await client.apiCall("GET", "/health");
		const report = reportedNetwork((await client.apiCall("GET", "/api/status")).data);
		if (!options.json)
			console.log(`Signet organization host\nTransport: ${client.transport}\n${describeNetwork(report)}`);
		const { network, bindHost, networkMode } = report;
		const daemon = { ...health, bindHost, networkMode };
		console.log(JSON.stringify({ transport: client.transport, daemon, network }, null, options.json ? undefined : 2));
		return;
	}
	if (!mode.ok && mode.reason === "http" && (mode.status === 401 || mode.status === 403)) {
		console.error("Organization host status requires the private socket or a signed-in remote target");
		process.exitCode = mode.status === 401 ? 3 : 4;
		return;
	}
	if (!mode.ok && namedTarget && !(await client.fetchDaemonResult("/health/live", { timeout: 1200 })).ok)
		throw daemonRequestFailure(mode, client.url);
	for (const path of namedTarget ? ["/health", "/api/status"] : []) {
		const answer = await client.fetchDaemonResult(path, { timeout: 1200 });
		if (!answer.ok && (answer.status === 401 || answer.status === 403)) throw daemonRequestFailure(answer, client.url);
	}
	return showStatus(options, { ...healthDeps, daemonTarget: () => client, namedTarget });
};
const setTargetPause = async (paused: boolean, options?: { path?: string; json?: boolean }): Promise<void> => {
	const remote = cliTransport();
	try {
		if (remote) {
			const selection = cliSelection();
			if (!selection.target.named) await requireWorkspaceDaemon(createDaemonClient(selection), selection.workspace);
			await onOrganization(organizationPause(remote, paused, options?.json));
		} else await (paused ? doPause : doResume)(options ?? {}, daemonDeps);
	} catch (error) {
		if (!options?.json) throw error;
		reportCommandError(error, true, undefined, process.stdout);
	}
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
		connectedHarnesses: listConnectedHarnesses,
		detectedHarnesses: detectHarnesses,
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
	extractPathOption,
	getDaemonStatus: () => getDaemonStatus(cliWorkspace(), daemonTarget()),
	hasDaemonProcess,
	isDaemonRunning: async () =>
		(await attemptAsync(() => fetchDaemonResult("/health/live", { timeout: 1200 })))?.ok === true,
	normalizeAgentPath,
	signetLogo,
	sleep,
	startDaemon,
	resolveDaemonLaunchSpec: (request) => resolveDaemonLaunchSpec(process.env, request),
	checkDaemonLaunch,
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
	daemonTarget,
};

const setupDeps: import("./features/setup-types.js").SetupDeps = {
	AGENTS_DIR,
	DEFAULT_PORT,
	configureHarnessHooks,
	connectedHarnesses: listConnectedHarnesses,
	copyDirRecursive,
	detectedHarnesses: detectHarnesses,
	detectExistingSetup,
	getSkillsSourceDir,
	getTemplatesDir,
	gitAddAndCommit,
	gitInit,
	isGitRepo,
	normalizeAgentPath,
	signetLogo,
	signetBanner: () => signetBanner({ version: VERSION }),
	startDaemon,
	syncBuiltinSkills,
	syncNativeEmbeddingModel,
};

registerAppCommands(program, {
	configureAgent: () => setupWizard({}, setupDeps),
	installNative: async (options) => {
		const result = installNativeBinary(options);
		printNativeInstallResult(result, options.json);
		if (await isDaemonRunning()) {
			const rebound = await startDaemon(
				AGENTS_DIR,
				resolveDaemonLaunchSpec(process.env, { runtime: "compiled", daemonPath: result.target }),
			);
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
		if (cliTransport()) return onOrganization(organizationLogs(fetchDaemonStream, options));
		if (options.json) throw new Error("JSON log output requires an organization target");
		return showLogs(options, daemonDeps);
	},
	showStatus: (options) => showTargetStatus(options),
});

registerAuthCommands(program, {
	saveUrl: (url) => saveDaemonLoginUrl(url),
	afterLogin: (context) =>
		onboardOrganizationHarnesses(context, {
			agentsDir: AGENTS_DIR,
			version: VERSION,
			interactive: process.stdin.isTTY === true,
			print: console.log,
			confirm: async (message) => {
				const value = await confirm({ message, initialValue: false });
				if (isCancel(value)) throw new SignetError("Login saved; no further harnesses were changed", "canceled");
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
	get configUrl() {
		return readDaemonUrlConfig(cliWorkspace());
	},
	agentsDir: AGENTS_DIR,
	version: VERSION,
});

registerGraphiqCommands(program, { agentsDir: AGENTS_DIR, fetchFromDaemon });
async function requireDaemon(): Promise<void> {
	await apiCall("GET", "/health/live");
}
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
registerRepairBackgroundSessionsCommand(repair, secretApiCall);

registerSecretCommands(program, {
	requireDaemon: async () => {},
	secretApiCall: secretCommandApiCall,
});

registerApiKeyCommands(program, { apiCall });

registerSkillCommands(program, {
	AGENTS_DIR,
	SKILLS_DIR,
	fetchFromDaemon,
	fetchDaemonResult,
	isDaemonRunning,
});

registerSourcesCommands(program, {
	agentsDir: AGENTS_DIR,
	secretApiCall,
	fetchDaemonResult,
	fetchDaemonRaw: fetchDaemonStream,
});

registerMemoryCommands(program, { secretApiCall: apiCall });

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
	fetchDaemonResult,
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
				return { success: true, config: setUpdateConfigOffline(body) } as T;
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
	fetchDaemonResult,
	getSkillsSourceDir,
	getTemplatesDir,
	connectedHarnesses: listConnectedHarnesses,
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
