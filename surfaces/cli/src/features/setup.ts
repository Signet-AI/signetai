import { setupOrganizationHost } from "./setup-organization.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenClawConnector } from "@signet/connector-openclaw";
import {
	IDENTITY_MODES,
	IDENTITY_PRESETS,
	type IdentityContextFileEntry,
	type IdentityMode,
	type IdentityPresetName,
	type IdentitySpecialFileEntry,
	NETWORK_MODES,
	type NetworkMode,
	disableGraphiqState,
	formatYaml,
	parseSimpleYaml,
	readNetworkMode,
	resolveIdentityModeFromConfig,
	resolveWorkspaceLayout,
	resolveWorkspaceLayoutAs,
	WORKSPACE_LAYOUT_V1,
	WORKSPACE_LAYOUT_V2,
} from "@signet/core";
import chalk from "chalk";
import ora from "ora";
import { validateName } from "../commands/agent.js";
import { createDaemonClient } from "../lib/daemon.js";
import { openDashboardWithDesktopFallback, openUrlWithFallback } from "../lib/open-url.js";
import { isDesktopWorkspacePath } from "../lib/workspace.js";
import { installGraphiqPlugin } from "./graphiq.js";
import { runDashboardSetupBootstrap, runFreshSetup } from "./setup-fresh.js";
import { aggregateRecallProviderIds } from "./setup-inference-connect.js";
import { enableDreamingInConfig, runExistingSetupWizard } from "./setup-migrate.js";
import { defaultAcpxModel, defaultExtractionModel } from "./setup-pipeline.js";
import { isBareDaemonOrigin, parseSetupPlan, setupPlanJsonSchema } from "./setup-plan.js";
import type { SetupApplyContext, SetupPlan } from "./setup-plan.js";
import { readSetupCorePluginEnabled, writeSetupCorePluginRegistry } from "./setup-plugins.js";
import { enforceSetupProtection, printSetupProtectionSummary } from "./setup-protection.js";
import {
	hasCommand,
	hasLlamaCppServer,
	resolveCommandPath,
	validateOllamaModelNonInteractive,
} from "./setup-providers.js";
import {
	DEPLOYMENT_TYPE_CHOICES,
	type DeploymentTypeChoice,
	EMBEDDING_PROVIDER_CHOICES,
	EXTRACTION_PROVIDER_CHOICES,
	type EmbeddingProviderChoice,
	type ExtractionProviderChoice,
	type HarnessChoice,
	OPENCLAW_RUNTIME_CHOICES,
	type OpenClawRuntimeChoice,
	SETUP_HARNESS_CHOICES,
	defaultEmbeddingProviderForDeployment,
	detectExtractionProviderFromAvailable,
	detectPreferredOpenClawWorkspace,
	failNonInteractiveSetup,
	failSetupValidation,
	findUnknownHarnessValues,
	formatDetectionSummary,
	getEmbeddingDimensions,
	hasExistingAgentState,
	hasExistingInteractiveSetupState,
	normalizeHarnessList,
	readErr,
	readHarnesses,
	readRecord,
	readString,
	resolveSetupExtractionProvider,
} from "./setup-shared.js";
import { promptTelemetryConsent } from "./telemetry-consent.js";
import type { SetupDeps, SetupWizardOptions } from "./setup-types.js";

const DEFAULT_OPENAI_COMPATIBLE_ENDPOINT = "http://127.0.0.1:1234/v1";

function refuseIncompleteV2Workspace(basePath: string): void {
	const layout = resolveWorkspaceLayout(basePath);
	if (layout.version !== WORKSPACE_LAYOUT_V2) return;
	const legacyDatabase = resolveWorkspaceLayoutAs(basePath, WORKSPACE_LAYOUT_V1).database;
	if (legacyDatabase === layout.database || !existsSync(legacyDatabase) || existsSync(layout.database)) return;
	failSetupValidation(
		`Workspace ${basePath} is marked as layout v2, but its legacy database exists at ${legacyDatabase} while the configured v2 database is missing at ${layout.database}.`,
		"Setup will not proceed. Preserve both paths and restore or migrate the database before retrying.",
	);
}

function normalizeHttpEndpoint(value: string | null | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

function normalizeDaemonOrigin(value: string | null | undefined): string | undefined {
	const endpoint = normalizeHttpEndpoint(value);
	return endpoint && isBareDaemonOrigin(endpoint) ? endpoint : undefined;
}

function resolveSetupExtractionEndpoint(options: {
	readonly provider: ExtractionProviderChoice;
	readonly requestedEndpoint?: string;
	readonly existingProvider?: ExtractionProviderChoice | null;
	readonly existingEndpoint?: string | null;
}): string | undefined {
	if (options.requestedEndpoint) return options.requestedEndpoint;
	if (options.provider === options.existingProvider && options.existingEndpoint) return options.existingEndpoint;
	if (options.provider === "openai-compatible") return DEFAULT_OPENAI_COMPATIBLE_ENDPOINT;
	return undefined;
}

const IDENTITY_PRESET_CHOICES = ["minimal", "hermes", "openclaw", "custom"] as const;
const IDENTITY_MODE_CHOICES = IDENTITY_MODES;

function cloneStartupFiles(preset: IdentityPresetName): IdentityContextFileEntry[] {
	return IDENTITY_PRESETS[preset].startup.map((entry) => ({ ...entry }));
}

function cloneSpecialFiles(preset: IdentityPresetName): IdentitySpecialFileEntry[] {
	return IDENTITY_PRESETS[preset].special.map((entry) => ({ ...entry }));
}

function writeCapabilitySelection(
	basePath: string,
	existingConfig: Record<string, unknown>,
	identityMode: IdentityMode,
	signetSecretsEnabled: boolean,
): void {
	const existingCapabilities = readRecord(existingConfig.capabilities);
	writeFileSync(
		join(basePath, "agent.yaml"),
		formatYaml({
			...existingConfig,
			capabilities: {
				...existingCapabilities,
				memory: { ...readRecord(existingCapabilities.memory), enabled: true, autoInject: true, memoryHead: true },
				secrets: { ...readRecord(existingCapabilities.secrets), enabled: signetSecretsEnabled },
				identity: { ...readRecord(existingCapabilities.identity), mode: identityMode },
			},
		}),
	);
}
function scaffoldIdentityIfNeeded(basePath: string, identityMode: IdentityMode, previousMode: IdentityMode): void {
	if (identityMode !== "managed" || previousMode === "managed") return;
	const requiredFiles: Record<string, string> = {
		"AGENTS.md": "# Agent Instructions\n\nYour agent instructions live here. Run `/onboarding` for a guided setup.\n",
		"SOUL.md": "# Soul\n\nYour agent's persona and character live here.\n",
		"IDENTITY.md": "# Identity\n\nYour agent's name and vibe live here.\n",
		"USER.md": "# About Your User\n\nYour preferences and profile live here.\n",
	};
	for (const [name, content] of Object.entries(requiredFiles)) {
		const filePath = join(basePath, name);
		if (!existsSync(filePath)) {
			writeFileSync(filePath, content);
		}
	}
}

interface ExtractionEnvironment {
	readonly availableExtractionProviders: ExtractionProviderChoice[];
	readonly acpxBin: string | undefined;
	readonly detectedProvider: ExtractionProviderChoice;
	readonly llamaCppServerAvailable: boolean;
}
function parseAgentFlag(raw: string): {
	name: string;
	memoryPolicy: "isolated" | "shared" | "group";
	memoryGroup?: string;
} {
	const parts = raw
		.split(":")
		.map((p) => p.trim())
		.filter(Boolean);
	if (parts.length < 2) {
		failSetupValidation(
			`Invalid --agent value: "${raw}". Expected name:policy[:group] (policy: isolated|shared|group).`,
		);
	}
	const [name, policyRaw, group] = parts;
	const nameErr = validateName(name);
	if (nameErr) {
		failSetupValidation(`Invalid --agent name "${name}": ${nameErr}`);
	}
	if (policyRaw !== "isolated" && policyRaw !== "shared" && policyRaw !== "group") {
		failSetupValidation(`Invalid --agent policy "${policyRaw}" in "${raw}". Expected isolated|shared|group.`);
	}
	if (policyRaw === "group" && !group) {
		failSetupValidation(`--agent "${name}:group" requires a group name: "${name}:group:<group>".`);
	}
	return { name, memoryPolicy: policyRaw, memoryGroup: group || undefined };
}
async function probeExtractionEnvironment(): Promise<ExtractionEnvironment> {
	const hasClaudeCommand = hasCommand("claude");
	const hasCodexCommand = hasCommand("codex");
	const hasOllamaCommand = hasCommand("ollama");
	const hasOpenCodeCommand = hasCommand("opencode");
	const hasKimiCommand = hasCommand("kimi");
	const acpxBin = resolveCommandPath("bunx") ?? resolveCommandPath("npx");
	const llamaCppServerAvailable = await hasLlamaCppServer();
	const availableExtractionProviders: ExtractionProviderChoice[] = [];
	if (acpxBin && (hasClaudeCommand || hasCodexCommand || hasOpenCodeCommand || hasKimiCommand))
		availableExtractionProviders.push("acpx");
	if (llamaCppServerAvailable) availableExtractionProviders.push("llama-cpp");
	if (hasClaudeCommand) availableExtractionProviders.push("claude-code");
	if (hasCodexCommand) availableExtractionProviders.push("codex");
	if (hasOllamaCommand) availableExtractionProviders.push("ollama");
	if (hasOpenCodeCommand) availableExtractionProviders.push("opencode");
	const detectedProvider = detectExtractionProviderFromAvailable(availableExtractionProviders);
	return { availableExtractionProviders, acpxBin, detectedProvider, llamaCppServerAvailable };
}
function loadPlanFromOptions(options: SetupWizardOptions): SetupPlan {
	if (options.file && options.json) {
		failSetupValidation("Pass either --file or --json, not both.");
	}
	let raw: string;
	if (options.file) {
		try {
			raw = readFileSync(options.file, "utf-8");
		} catch (err) {
			failSetupValidation(`Could not read plan file ${options.file}: ${readErr(err)}`);
		}
	} else {
		raw = options.json ?? "";
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		failSetupValidation(`Setup plan is not valid JSON: ${readErr(err)}`);
	}
	try {
		return parseSetupPlan(parsed);
	} catch (err) {
		failSetupValidation(err instanceof Error ? err.message : String(err));
	}
}
async function buildHeadlessApplyContext(
	options: SetupWizardOptions,
	basePath: string,
	plan: SetupPlan,
	_deps: SetupDeps,
	existingAgentsDir: boolean,
): Promise<SetupApplyContext> {
	const { availableExtractionProviders, acpxBin } = await probeExtractionEnvironment();
	let openclawConfigCount = 0;
	if (plan.harnesses.includes("openclaw")) {
		openclawConfigCount = new OpenClawConnector().getDiscoveredConfigPaths().length;
	}
	return {
		basePath,
		existingAgentsDir,
		nonInteractive: true,
		allowUnprotectedWorkspace: options.allowUnprotectedWorkspace === true,
		createLocalBackup: options.createLocalBackup === true,
		availableExtractionProviders,
		acpxBin,
		openclawConfigCount,
		openDashboard: options.openDashboard === true,
	};
}
function hasInteractiveSetupConfiguration(options: SetupWizardOptions): boolean {
	const values: readonly (string | undefined)[] = [
		options.name,
		options.description,
		options.deploymentType,
		options.networkMode,
		options.embeddingProvider,
		options.embeddingModel,
		options.extractionProvider,
		options.extractionModel,
		options.extractionEndpoint,
		options.aggregateRecallProvider,
		options.aggregateRecallModel,
		options.aggregateRecallEndpoint,
		options.openclawRuntimePath,
		options.identityPreset,
		options.identityMode,
		options.remoteUrl,
	];
	const lists: readonly (readonly string[] | undefined)[] = [options.harness, options.agent, options.obsidianSource];
	return (
		values.some((value) => value !== undefined) ||
		lists.some((value) => (value?.length ?? 0) > 0) ||
		options.configureOpenclawWorkspace === true ||
		options.disableSignetSecrets === true ||
		options.withGraphiq === true ||
		options.disableGraphiq === true ||
		options.enableDreaming === true ||
		options.skipGit === true
	);
}

const EXISTING_INSTALL_OPTIONS: ReadonlySet<string> = new Set<keyof SetupWizardOptions>([
	"path",
	"nonInteractive",
	"deploymentType",
	"harness",
	"identityMode",
	"skipGit",
	"openDashboard",
	"allowUnprotectedWorkspace",
	"createLocalBackup",
	"disableSignetSecrets",
	"withGraphiq",
	"disableGraphiq",
	"enableDreaming",
]);

function providedOptions(options: SetupWizardOptions): string[] {
	return Object.entries(options)
		.filter(([, value]) => value !== undefined && value !== false && (!Array.isArray(value) || value.length > 0))
		.map(([key]) => key);
}

function refuseFreshInstallOptions(options: SetupWizardOptions): void {
	const flags = providedOptions(options)
		.filter((key) => !EXISTING_INSTALL_OPTIONS.has(key))
		.map((key) => `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`);
	if (flags.length === 0) return;
	failSetupValidation(
		`These flags are not supported on an existing installation: ${flags.join(", ")}.`,
		"Nothing was changed. Run signet setup to change the agent name or providers in the dashboard, or set daemon.url in agent.yaml to use a remote daemon.",
	);
}

export async function setupWizard(options: SetupWizardOptions, deps: SetupDeps): Promise<void> {
	if (options.host) {
		await setupOrganizationHost(options, deps);
		return;
	}
	if (options.nonInteractive || options.schema || options.file || options.json || options.dryRun) {
		await applySetupOptions(options, deps);
		return;
	}
	if (!process.stdin.isTTY) {
		failSetupValidation(
			"signet setup is interactive and requires a TTY.",
			"For headless use, pass --non-interactive with explicit flags, or --file/--json with a setup plan (see --schema).",
		);
	}
	const basePath = deps.normalizeAgentPath(deps.normalizeStringValue(options.path) ?? deps.AGENTS_DIR);
	const existing = deps.detectExistingSetup(basePath);
	refuseIncompleteV2Workspace(basePath);
	const hasExistingState = hasExistingInteractiveSetupState(existing);
	if (hasExistingState) {
		const changes = providedOptions(options).filter((key) => key !== "path" && key !== "openDashboard");
		if (changes.length)
			throw new Error(
				"Use --non-interactive to apply supported flags to an existing workspace, or run signet setup to open its settings.",
			);
	}
	console.log(deps.signetBanner());
	console.log(chalk.dim(`  Workspace: ${basePath}`));
	let shouldStartLocalDaemon = hasExistingState;
	if (!existing.agentYaml && !existing.configYaml && hasExistingState) {
		await runExistingSetupWizard(basePath, existing, {}, deps, {
			openDashboard: options.openDashboard === true,
			skipGit: options.skipGit === true,
			allowUnprotectedWorkspace: options.allowUnprotectedWorkspace === true,
			createLocalBackup: options.createLocalBackup === true,
		});
		await promptTelemetryConsent(basePath);
		return;
	}
	if (!existing.agentYaml && !existing.configYaml && !existing.memoryDb) {
		const bootstrapClient = createDaemonClient(deps.DEFAULT_PORT, basePath);
		if (!options.remoteUrl && bootstrapClient.localWorkspace) {
			const runningStatus = await bootstrapClient.fetchDaemonResult<{ agentsDir: string }>("/api/status", {
				timeout: 1_000,
			});
			if (runningStatus.ok && runningStatus.data.agentsDir !== basePath) {
				throw new Error(
					"Another workspace is running at this address. Stop it or select its workspace before continuing setup.",
				);
			}
			if (!runningStatus.ok && runningStatus.reason !== "offline") {
				throw new Error(
					`Could not verify the local Signet workspace (${runningStatus.error ?? runningStatus.reason}). Refusing to initialize another workspace on the same address.`,
				);
			}
		}
		if (hasInteractiveSetupConfiguration(options)) {
			await applySetupOptions(
				{
					...options,
					path: basePath,
					nonInteractive: true,
					openDashboard: false,
				},
				deps,
			);
		} else {
			await runDashboardSetupBootstrap(
				basePath,
				{
					allowUnprotectedWorkspace: options.allowUnprotectedWorkspace === true,
					createLocalBackup: options.createLocalBackup === true,
				},
				deps,
			);
			shouldStartLocalDaemon = true;
		}
	}
	const client = createDaemonClient(deps.DEFAULT_PORT, basePath);
	if (client.localWorkspace && shouldStartLocalDaemon && !(await deps.startDaemon(basePath))) {
		throw new Error("Could not start Signet. Run signet doctor for recovery details; your workspace was preserved.");
	}
	const status = await client.fetchDaemonResult<{ agentsDir: string }>("/api/status");
	if (!status.ok)
		throw new Error(`Signet is not ready: ${status.error ?? status.reason}. Run signet doctor, then retry setup.`);
	if (client.localWorkspace && status.data.agentsDir !== basePath)
		throw new Error(
			"Another workspace is running at this address. Stop it or select its workspace before continuing setup.",
		);
	await promptTelemetryConsent(basePath);
	const url = `${client.url}/#setup/personal`;
	console.log(chalk.cyan(`  Continue setup: ${url}`));
	console.log(chalk.dim("  Connect your provider, select a memory model, and test the connection."));
	if (client.localWorkspace && isDesktopWorkspacePath(basePath)) {
		await openDashboardWithDesktopFallback(url, "setup");
	} else {
		await openUrlWithFallback(url);
	}
}

async function applySetupOptions(options: SetupWizardOptions, deps: SetupDeps): Promise<void> {
	if (options.schema) {
		console.log(JSON.stringify(setupPlanJsonSchema(), null, 2));
		return;
	}
	if (options.file || options.json) {
		const explicitPath = deps.normalizeStringValue(options.path);
		const basePath = deps.normalizeAgentPath(explicitPath ?? deps.AGENTS_DIR);
		const plan = loadPlanFromOptions(options);
		if (options.dryRun) {
			console.log(JSON.stringify(plan, null, 2));
			return;
		}
		const existing = deps.detectExistingSetup(basePath);
		refuseIncompleteV2Workspace(basePath);
		if (hasExistingAgentState(existing)) {
			failSetupValidation(
				`An existing Signet installation was found at ${basePath}.`,
				"--file/--json performs a fresh setup. To reconfigure an existing install, run the interactive wizard or use --non-interactive with supported flags.",
			);
		}
		const context = await buildHeadlessApplyContext(options, basePath, plan, deps, existing.agentsDir);
		await runFreshSetup(plan, context, deps);
		return;
	}
	if (!options.dryRun) return applyFlagSetup(options, deps);
	const log = console.log;
	console.log = console.error;
	try {
		await applyFlagSetup(options, deps);
	} finally {
		console.log = log;
	}
}

async function applyFlagSetup(options: SetupWizardOptions, deps: SetupDeps): Promise<void> {
	if (!options.nonInteractive && !process.stdin.isTTY) {
		failSetupValidation(
			"signet setup is interactive and requires a TTY.",
			"For headless use, pass --non-interactive with explicit flags, or --file/--json with a setup plan (see --schema).",
		);
	}

	console.log(deps.signetLogo());

	console.log();
	const explicitPath = deps.normalizeStringValue(options.path);
	let basePath = deps.normalizeAgentPath(explicitPath ?? deps.AGENTS_DIR);

	if (!explicitPath) {
		const defaultDetection = deps.detectExistingSetup(basePath);
		if (!hasExistingAgentState(defaultDetection)) {
			const openClawWorkspace = detectPreferredOpenClawWorkspace(basePath, deps);
			if (openClawWorkspace) {
				basePath = openClawWorkspace;
			}
		}
	}

	const existing = deps.detectExistingSetup(basePath);
	refuseIncompleteV2Workspace(basePath);

	console.log(chalk.dim("  Running in non-interactive mode"));
	if (!explicitPath && basePath !== deps.AGENTS_DIR) {
		console.log(chalk.dim(`  Using detected OpenClaw workspace: ${basePath}`));
	}
	console.log();

	let existingConfig: Record<string, unknown> = {};
	if (existing.agentYaml) {
		try {
			const yaml = readFileSync(join(basePath, "agent.yaml"), "utf-8");
			existingConfig = parseSimpleYaml(yaml);
		} catch {}
	}

	const existingAgent = readRecord(existingConfig.agent);
	const existingEmbedding = readRecord(existingConfig.embedding);
	const existingSearch = readRecord(existingConfig.search);
	const existingMemory = readRecord(existingConfig.memory);
	const existingPipeline = readRecord(existingMemory.pipelineV2);
	const existingExtraction = readRecord(existingPipeline.extraction);
	const existingExtractionEndpoint =
		readString(existingPipeline.extractionEndpoint) ??
		readString(existingPipeline.extractionBaseUrl) ??
		readString(existingExtraction.endpoint) ??
		readString(existingExtraction.base_url);
	const rawDeploymentType = deps.normalizeStringValue(options.deploymentType);
	const requestedDeploymentType = deps.normalizeChoice(rawDeploymentType, DEPLOYMENT_TYPE_CHOICES);
	const rawEmbeddingProvider = deps.normalizeStringValue(options.embeddingProvider);
	const requestedEmbeddingProvider = deps.normalizeChoice(rawEmbeddingProvider, EMBEDDING_PROVIDER_CHOICES);
	const rawExtractionProvider = deps.normalizeStringValue(options.extractionProvider);
	const requestedExtractionProvider = deps.normalizeChoice(rawExtractionProvider, EXTRACTION_PROVIDER_CHOICES);
	const rawExtractionEndpoint = deps.normalizeStringValue(options.extractionEndpoint);
	const requestedExtractionEndpoint = normalizeHttpEndpoint(rawExtractionEndpoint);
	const requestedAggregateRecallProvider = deps.normalizeChoice(
		options.aggregateRecallProvider,
		aggregateRecallProviderIds(),
	);
	if (options.aggregateRecallProvider && !requestedAggregateRecallProvider) {
		failSetupValidation(
			`Unknown --aggregate-recall-provider value: ${options.aggregateRecallProvider}. Valid choices: ${aggregateRecallProviderIds().join(", ")}.`,
		);
	}
	const existingName = readString(existingConfig.name) ?? readString(existingAgent.name) ?? "My Agent";
	const existingDesc =
		readString(existingConfig.description) ?? readString(existingAgent.description) ?? "Personal AI assistant";
	const existingHarnesses = readHarnesses(existingConfig.harnesses);
	const normalizedExistingHarnesses = normalizeHarnessList(existingHarnesses, deps);
	const existingNetworkMode = readNetworkMode(existingConfig);
	const existingIdentity = readRecord(existingConfig.identity);
	const configuredIdentityMode = deps.normalizeChoice(options.identityMode, IDENTITY_MODE_CHOICES);
	const existingIdentityMode = resolveIdentityModeFromConfig(existingConfig);
	const existingSetupIdentityMode: IdentityMode = existingIdentityMode === "passthrough" ? "off" : existingIdentityMode;
	const configuredIdentityPreset = deps.normalizeChoice(options.identityPreset, IDENTITY_PRESET_CHOICES);
	const existingIdentityPreset = deps.normalizeChoice(existingIdentity.preset, IDENTITY_PRESET_CHOICES);
	if (options.identityMode && !configuredIdentityMode) {
		failSetupValidation(
			`Unknown --identity-mode value: ${options.identityMode}. Valid choices: ${IDENTITY_MODE_CHOICES.join(", ")}.`,
		);
	}
	if (options.identityPreset && !configuredIdentityPreset) {
		failSetupValidation(
			`Unknown --identity-preset value: ${options.identityPreset}. Valid choices: ${IDENTITY_PRESET_CHOICES.join(", ")}.`,
		);
	}
	const {
		availableExtractionProviders: availableToolExtractionProviders,
		acpxBin,
		detectedProvider,
	} = await probeExtractionEnvironment();

	if (rawDeploymentType && !requestedDeploymentType) {
		failSetupValidation(
			`Unknown --deployment-type value: ${rawDeploymentType}. Valid choices: ${DEPLOYMENT_TYPE_CHOICES.join(", ")}.`,
		);
	}
	if (rawEmbeddingProvider && !requestedEmbeddingProvider) {
		failSetupValidation(
			`Unknown --embedding-provider value: ${rawEmbeddingProvider}. Valid choices: ${EMBEDDING_PROVIDER_CHOICES.join(", ")}.`,
		);
	}
	if (rawExtractionProvider && !requestedExtractionProvider) {
		failSetupValidation(
			`Unknown --extraction-provider value: ${rawExtractionProvider}. Valid choices: ${EXTRACTION_PROVIDER_CHOICES.join(", ")}.`,
		);
	}
	if (rawExtractionEndpoint && !requestedExtractionEndpoint) {
		failSetupValidation("--extraction-endpoint must be an http:// or https:// URL.");
	}
	const unknownHarnessValues = findUnknownHarnessValues(options.harness, deps);
	if (unknownHarnessValues.length > 0) {
		failNonInteractiveSetup(
			`Unknown --harness value(s): ${unknownHarnessValues.join(", ")}. Valid choices: ${SETUP_HARNESS_CHOICES.join(", ")}.`,
		);
	}

	if (existing.agentsDir && existing.memoryDb) refuseFreshInstallOptions(options);
	if (options.dryRun && hasExistingAgentState(existing)) {
		failSetupValidation(
			`An existing Signet installation was found at ${basePath}.`,
			"--dry-run previews a fresh setup only; nothing was changed.",
		);
	}

	if (existing.agentsDir && existing.memoryDb) {
		console.log(chalk.green("  ✓ Existing Signet installation detected"));
		console.log(chalk.dim(`    ${basePath}`));
		console.log();

		const protection = await enforceSetupProtection({
			basePath,
			nonInteractive: true,
			allowUnprotectedWorkspace: options.allowUnprotectedWorkspace === true,
			createLocalBackup: options.createLocalBackup === true,
		});
		const signetSecretsEnabled = await resolveSignetSecretsCorePluginSelection(basePath, options);
		const graphiqEnabled = await resolveGraphiqPluginSelection(basePath, options);
		if (existing.agentYaml) {
			const configToWrite = options.enableDreaming === true ? enableDreamingInConfig(existingConfig) : existingConfig;
			writeCapabilitySelection(
				basePath,
				configToWrite,
				configuredIdentityMode ?? existingSetupIdentityMode,
				signetSecretsEnabled,
			);
			scaffoldIdentityIfNeeded(
				basePath,
				configuredIdentityMode ?? existingSetupIdentityMode,
				existingSetupIdentityMode,
			);
		}
		writeSetupCorePluginRegistry(basePath, { signetSecretsEnabled, graphiqEnabled });
		if (graphiqEnabled) {
			await installGraphiqPlugin({ agentsDir: basePath });
		} else {
			disableGraphiqState(basePath);
		}

		const resolvedIdentityMode = configuredIdentityMode ?? existingSetupIdentityMode;
		if (resolvedIdentityMode !== "managed" && existingIdentityMode === "managed") {
			const h = existing.harnesses;
			const detectedIds = new Set<string>();
			if (h.claudeCode) detectedIds.add("claude-code");
			if (h.openclaw) detectedIds.add("openclaw");
			if (h.opencode) detectedIds.add("opencode");
			if (h.forge) detectedIds.add("forge");
			if (h.codex) detectedIds.add("codex");
			if (h.kimi) detectedIds.add("kimi");
			if (h.museCode) detectedIds.add("muse-code");
			if (h.ohMyPi) detectedIds.add("oh-my-pi");
			if (h.pi) detectedIds.add("pi");
			if (h.hermesAgent) detectedIds.add("hermes-agent");
			if (h.gemini) detectedIds.add("gemini");
			const configured = deps.loadConfiguredHarnesses?.(basePath) ?? [];
			for (const id of configured) detectedIds.add(id);
			for (const harness of detectedIds) {
				try {
					await deps.configureHarnessHooks(harness, basePath);
				} catch {}
			}
		}

		const requestedHarnesses = normalizeHarnessList(options.harness, deps);
		if (requestedHarnesses.length > 0) {
			for (const harness of requestedHarnesses) {
				try {
					await deps.configureHarnessHooks(harness, basePath);
				} catch (err) {
					console.warn(
						chalk.yellow(`  ⚠ Could not configure ${harness}: ${err instanceof Error ? err.message : String(err)}`),
					);
				}
			}
		}

		const running = await deps.isDaemonRunning();
		if (!running) {
			const spinner = ora("Starting daemon...").start();
			const started = await deps.startDaemon(basePath);
			if (started) {
				spinner.succeed("Daemon started");
			} else {
				spinner.fail("Failed to start daemon");
			}
		}

		if (options.openDashboard === true) {
			const url = `http://127.0.0.1:${deps.DEFAULT_PORT}`;
			if (isDesktopWorkspacePath(basePath)) {
				await openDashboardWithDesktopFallback(url, "dashboard");
			} else {
				await openUrlWithFallback(url);
			}
		}

		printSetupProtectionSummary(protection);
		return;
	} else if (hasExistingAgentState(existing)) {
		console.log(
			chalk.cyan(
				existing.identityFiles.length > 0 ? "  Detected existing agent identity" : "  Detected existing workspace data",
			),
		);
		console.log(chalk.dim(`    ${basePath}`));
		console.log();
		console.log(formatDetectionSummary(existing));
		console.log();

		console.log(chalk.bold("  Signet will:"));
		console.log(chalk.dim("    1. Create agent.yaml while preserving existing workspace data"));
		console.log(chalk.dim("    2. Preserve existing memory and transcript data for migration"));
		console.log(chalk.dim("    3. Sync built-in skills + unify external skill sources"));
		console.log(chalk.dim("    4. Install connectors for detected harnesses"));
		console.log(chalk.dim("    5. Keep all existing files unchanged"));
		console.log();

		const deploymentType: DeploymentTypeChoice = requestedDeploymentType ?? "local";
		const existingEmbeddingProvider = deps.normalizeChoice(existingEmbedding.provider, EMBEDDING_PROVIDER_CHOICES);
		const existingExtractionProvider =
			deps.normalizeChoice(existingPipeline.extractionProvider, EXTRACTION_PROVIDER_CHOICES) ||
			deps.normalizeChoice(existingExtraction.provider, EXTRACTION_PROVIDER_CHOICES);
		const migrationEmbeddingProvider =
			requestedEmbeddingProvider ?? existingEmbeddingProvider ?? defaultEmbeddingProviderForDeployment(deploymentType);
		const migrationExtractionProvider = resolveSetupExtractionProvider({
			deploymentType,
			requestedProvider: requestedExtractionProvider,
			providerFromConfig: existingExtractionProvider,
			preserveExisting: true,
			detectedProvider,
			availableProviders: availableToolExtractionProviders,
			preferredHarnesses: normalizedExistingHarnesses,
		});
		const migrationExtractionEndpoint = resolveSetupExtractionEndpoint({
			provider: migrationExtractionProvider,
			requestedEndpoint: requestedExtractionEndpoint,
			existingProvider: existingExtractionProvider,
			existingEndpoint: existingExtractionEndpoint,
		});

		const signetSecretsEnabled = await resolveSignetSecretsCorePluginSelection(basePath, options);
		const graphiqEnabled = await resolveGraphiqPluginSelection(basePath, options);

		await runExistingSetupWizard(basePath, existing, existingConfig, deps, {
			nonInteractive: true,
			identityMode: configuredIdentityMode ?? existingSetupIdentityMode,
			openDashboard: options.openDashboard === true,
			skipGit: options.skipGit === true,
			allowUnprotectedWorkspace: options.allowUnprotectedWorkspace === true,
			createLocalBackup: options.createLocalBackup === true,
			embeddingProvider: migrationEmbeddingProvider,
			embeddingModel: deps.normalizeStringValue(options.embeddingModel) || undefined,
			extractionProvider: migrationExtractionProvider,
			extractionModel: deps.normalizeStringValue(options.extractionModel) || undefined,
			extractionEndpoint: migrationExtractionEndpoint,
			availableExtractionProviders: availableToolExtractionProviders,
			acpxBin,
			dreamingEnabled: options.enableDreaming === true,
			signetSecretsEnabled,
			graphiqEnabled,
		});
		return;
	} else {
		console.log(chalk.bold("  Let's set up your Signet workspace.\n"));

		console.log();
	}

	const identityMode: IdentityMode = configuredIdentityMode ?? existingSetupIdentityMode;

	const identityPreset: IdentityPresetName = configuredIdentityPreset ?? existingIdentityPreset ?? "minimal";

	const startupIdentityFiles = identityMode === "managed" ? cloneStartupFiles(identityPreset) : [];
	const specialIdentityFiles = identityMode === "managed" ? cloneSpecialFiles(identityPreset) : [];

	const configuredName = deps.normalizeStringValue(options.name);
	const agentName = configuredName || existingName;

	let harnesses: HarnessChoice[] = [];

	const requestedHarnesses = normalizeHarnessList(options.harness, deps);

	if (requestedHarnesses.length > 0) {
		harnesses = requestedHarnesses;
	} else {
		harnesses = normalizeHarnessList(existingHarnesses, deps);
	}

	let configureOpenClawWs = false;
	let openclawRuntimePath: OpenClawRuntimeChoice = "plugin";
	let openclawConfigCount = 0;
	if (harnesses.includes("openclaw")) {
		const connector = new OpenClawConnector();
		const existingConfigs = connector.getDiscoveredConfigPaths();
		openclawConfigCount = existingConfigs.length;

		configureOpenClawWs = options.configureOpenclawWorkspace === true && existingConfigs.length > 0;
		openclawRuntimePath = deps.normalizeChoice(options.openclawRuntimePath, OPENCLAW_RUNTIME_CHOICES) ?? "plugin";
	}

	const configuredDescription = deps.normalizeStringValue(options.description);
	const agentDescription = configuredDescription || existingDesc;

	const signetSecretsEnabled = await resolveSignetSecretsCorePluginSelection(basePath, options);
	const graphiqEnabled = await resolveGraphiqPluginSelection(basePath, options);
	const requestedRemoteUrl = normalizeDaemonOrigin(deps.normalizeStringValue(options.remoteUrl));
	if (options.remoteUrl && !requestedRemoteUrl) {
		failSetupValidation("--remote-url must be a bare http:// or https:// origin (no path, query, or credentials).");
	}

	const networkMode: NetworkMode = deps.normalizeChoice(options.networkMode, NETWORK_MODES) ?? existingNetworkMode;
	const daemonUrl = requestedRemoteUrl ?? undefined;
	const deploymentType: DeploymentTypeChoice = requestedDeploymentType ?? "local";

	const providerFromConfig = deps.normalizeChoice(existingEmbedding.provider, EMBEDDING_PROVIDER_CHOICES);
	const embeddingProvider: EmbeddingProviderChoice =
		requestedEmbeddingProvider ?? providerFromConfig ?? defaultEmbeddingProviderForDeployment(deploymentType);

	let embeddingModel = "nomic-embed-text";
	let embeddingDimensions = 768;

	if (embeddingProvider === "native") {
		embeddingModel = "nomic-embed-text-v1.5";
		embeddingDimensions = 768;
	} else if (embeddingProvider === "ollama") {
		const configuredModel =
			deps.normalizeStringValue(options.embeddingModel) ||
			deps.normalizeStringValue(existingEmbedding.model) ||
			"nomic-embed-text";
		embeddingModel = configuredModel;
		embeddingDimensions = getEmbeddingDimensions(configuredModel);

		const ollamaCheck = await validateOllamaModelNonInteractive(configuredModel);
		if (!ollamaCheck.available || !ollamaCheck.modelInstalled) {
			console.log(chalk.yellow(`  ⚠ ${ollamaCheck.error ?? "Ollama embedding model not available"}`));
			console.log(
				chalk.yellow(
					"  Keeping embedding provider 'ollama'; setup will continue, but embeddings stay unavailable until Ollama is reachable and the model is installed.",
				),
			);
			console.log(chalk.dim("  Run 'signet doctor' after fixing Ollama, or rerun 'signet setup'."));
		}
	} else if (embeddingProvider === "llama-cpp") {
		embeddingModel =
			deps.normalizeStringValue(options.embeddingModel) ||
			deps.normalizeStringValue(existingEmbedding.model) ||
			"nomic-embed-text-v1.5";
		embeddingDimensions = getEmbeddingDimensions(embeddingModel);
	} else if (embeddingProvider === "openai") {
		const configuredModel =
			deps.normalizeChoice(options.embeddingModel, ["text-embedding-3-small", "text-embedding-3-large"]) ||
			deps.normalizeChoice(existingEmbedding.model, ["text-embedding-3-small", "text-embedding-3-large"]) ||
			"text-embedding-3-small";
		embeddingModel = configuredModel;
		embeddingDimensions = getEmbeddingDimensions(configuredModel);
	}

	const existingSetupExtractionProvider =
		deps.normalizeChoice(existingPipeline.extractionProvider, EXTRACTION_PROVIDER_CHOICES) ||
		deps.normalizeChoice(existingExtraction.provider, EXTRACTION_PROVIDER_CHOICES);
	const extractionProvider: ExtractionProviderChoice = resolveSetupExtractionProvider({
		deploymentType,
		requestedProvider: requestedExtractionProvider,
		providerFromConfig: existingSetupExtractionProvider,
		preserveExisting: false,
		detectedProvider,
		availableProviders: availableToolExtractionProviders,
		preferredHarnesses: harnesses,
	});
	let extractionModel = "haiku";

	if (extractionProvider === "acpx") {
		extractionModel =
			deps.normalizeStringValue(options.extractionModel) ||
			deps.normalizeStringValue(existingPipeline.extractionModel) ||
			deps.normalizeStringValue(existingExtraction.model) ||
			defaultAcpxModel(harnesses, availableToolExtractionProviders);
	} else if (extractionProvider === "claude-code") {
		extractionModel =
			deps.normalizeStringValue(options.extractionModel) ||
			deps.normalizeStringValue(existingPipeline.extractionModel) ||
			deps.normalizeStringValue(existingExtraction.model) ||
			defaultExtractionModel("claude-code");
	} else if (extractionProvider === "codex") {
		extractionModel =
			deps.normalizeStringValue(options.extractionModel) ||
			deps.normalizeStringValue(existingPipeline.extractionModel) ||
			deps.normalizeStringValue(existingExtraction.model) ||
			defaultExtractionModel("codex");
	} else if (extractionProvider === "opencode") {
		extractionModel =
			deps.normalizeStringValue(options.extractionModel) ||
			deps.normalizeStringValue(existingPipeline.extractionModel) ||
			deps.normalizeStringValue(existingExtraction.model) ||
			defaultExtractionModel("opencode");
	} else if (extractionProvider === "openrouter") {
		extractionModel =
			deps.normalizeStringValue(options.extractionModel) ||
			deps.normalizeStringValue(existingPipeline.extractionModel) ||
			deps.normalizeStringValue(existingExtraction.model) ||
			defaultExtractionModel("openrouter");
	} else if (extractionProvider === "openai-compatible") {
		extractionModel =
			deps.normalizeStringValue(options.extractionModel) ||
			deps.normalizeStringValue(existingPipeline.extractionModel) ||
			deps.normalizeStringValue(existingExtraction.model) ||
			defaultExtractionModel("openai-compatible");
	} else if (extractionProvider === "ollama") {
		extractionModel =
			deps.normalizeStringValue(options.extractionModel) ||
			deps.normalizeStringValue(existingPipeline.extractionModel) ||
			deps.normalizeStringValue(existingExtraction.model) ||
			defaultExtractionModel("ollama");
	}

	const extractionEndpoint = resolveSetupExtractionEndpoint({
		provider: extractionProvider,
		requestedEndpoint: requestedExtractionEndpoint,
		existingProvider: existingSetupExtractionProvider,
		existingEndpoint: existingExtractionEndpoint,
	});
	const aggregateRecallProvider =
		deps.normalizeChoice(options.aggregateRecallProvider, aggregateRecallProviderIds()) ?? undefined ?? undefined;
	const aggregateRecallModel = deps.normalizeStringValue(options.aggregateRecallModel) ?? undefined;
	const aggregateRecallEndpoint =
		normalizeHttpEndpoint(deps.normalizeStringValue(options.aggregateRecallEndpoint)) ??
		(aggregateRecallProvider === "openai-compatible" ? DEFAULT_OPENAI_COMPATIBLE_ENDPOINT : undefined);

	const searchTopK = deps.parseIntegerValue(existingSearch.top_k) ?? 20;
	const searchMinScore = deps.parseSearchBalanceValue(existingSearch.min_score) ?? 0.3;
	const memorySessionBudget = deps.parseIntegerValue(existingMemory.session_budget) ?? 2000;
	const memoryDecayRate = deps.parseSearchBalanceValue(existingMemory.decay_rate) ?? 0.95;

	const dreamingEnabled = options.enableDreaming ?? (!existing.agentYaml && !existing.configYaml && !existing.memoryDb);

	let gitEnabled = false;
	const shouldSkipGit = options.skipGit === true;

	if (existing.agentsDir) {
		if (deps.isGitRepo(basePath)) {
			gitEnabled = true;
			console.log(chalk.dim("  Git repo detected. Will create backup commit before changes."));
		} else if (options.dryRun) {
			gitEnabled = !shouldSkipGit;
		} else if (!shouldSkipGit) {
			const initGit = true;

			if (initGit) {
				const initialized = await deps.gitInit(basePath);
				if (initialized) {
					gitEnabled = true;
					console.log(chalk.dim("  ✓ Git initialized"));
				} else {
					console.log(chalk.yellow("  ⚠ Could not initialize git"));
				}
			}
		}
	} else if (!shouldSkipGit) {
		const initGit = true;
		gitEnabled = initGit;
	}
	const agents: { name: string; memoryPolicy: "isolated" | "shared" | "group"; memoryGroup?: string }[] = [];

	const seen = new Set<string>();
	for (const raw of options.agent ?? []) {
		const parsed = parseAgentFlag(raw);
		if (seen.has(parsed.name)) {
			console.warn(chalk.yellow(`  ⚠ duplicate --agent "${parsed.name}" ignored`));
			continue;
		}
		seen.add(parsed.name);
		agents.push(parsed);
	}
	const sources: { type: "obsidian"; path: string; name?: string }[] = [];

	for (const raw of options.obsidianSource ?? []) {
		const [path, name] = raw.split("::").map((p) => p.trim());
		if (path) sources.push({ type: "obsidian", path, name: name || undefined });
	}

	const plan: SetupPlan = {
		agentName,
		agentDescription,
		networkMode,
		harnesses,
		openclawRuntimePath,
		configureOpenClawWs,
		embeddingProvider,
		embeddingModel,
		embeddingDimensions,
		extractionProvider,
		extractionModel,
		extractionEndpoint,
		aggregateRecallProvider,
		aggregateRecallModel,
		aggregateRecallEndpoint,
		searchTopK,
		searchMinScore,
		memorySessionBudget,
		memoryDecayRate,
		gitEnabled,
		signetSecretsEnabled,
		graphiqEnabled,
		identityMode,
		identityPreset,
		startupIdentityFiles,
		specialIdentityFiles,
		dreamingEnabled,
		daemonUrl,
		agents: agents.length > 0 ? agents : undefined,
		sources: sources.length > 0 ? sources : undefined,
	};

	const context: SetupApplyContext = {
		basePath,
		existingAgentsDir: existing.agentsDir,
		nonInteractive: true,
		allowUnprotectedWorkspace: options.allowUnprotectedWorkspace === true,
		createLocalBackup: options.createLocalBackup === true,
		availableExtractionProviders: availableToolExtractionProviders,
		acpxBin,
		openclawConfigCount,
		openDashboard: options.openDashboard === true,
	};
	try {
		parseSetupPlan(plan);
	} catch (err) {
		failSetupValidation(err instanceof Error ? err.message : String(err));
	}

	if (options.dryRun) {
		process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
		return;
	}

	await runFreshSetup(plan, context, deps);
}

async function resolveGraphiqPluginSelection(basePath: string, options: SetupWizardOptions): Promise<boolean> {
	const current = readSetupCorePluginEnabled(basePath, "signet.graphiq");
	const defaultEnabled = current ?? false;
	if (options.withGraphiq === true) return true;
	if (options.disableGraphiq === true) return false;
	return defaultEnabled;
}

async function resolveSignetSecretsCorePluginSelection(
	basePath: string,
	options: SetupWizardOptions,
): Promise<boolean> {
	const current = readSetupCorePluginEnabled(basePath);
	const defaultEnabled = current ?? true;
	if (options.disableSignetSecrets === true) return false;
	return defaultEnabled;
}
