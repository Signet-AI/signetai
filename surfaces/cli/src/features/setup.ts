import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenClawConnector } from "@signet/connector-openclaw";
import {
	disableGraphiqState,
	type IdentityMode,
	type ResolvedIdentityMode,
	formatYaml,
	parseRuntimeYaml,
	resolveIdentityModeFromConfig,
	resolveWorkspaceLayout,
	resolveWorkspaceLayoutAs,
	WORKSPACE_LAYOUT_V1,
	WORKSPACE_LAYOUT_V2,
} from "@signet/core";
import chalk from "chalk";
import ora from "ora";
import { createDaemonClient } from "../lib/daemon.js";
import { openDashboardWithDesktopFallback, openUrlWithFallback } from "../lib/open-url.js";
import type { SetupDetection } from "../lib/setup-detection.js";
import { isDesktopWorkspacePath } from "../lib/workspace.js";
import { installGraphiqPlugin } from "./graphiq.js";
import {
	compileFreshPlan,
	type ExtractionEnvironment,
	inferExtractionProvider,
	probeExtractionEnvironment,
} from "./setup-compile.js";
import { openSetupDashboard } from "./setup-dashboard.js";
import { decodeSetupFlags, refuseUnsupportedFlags, type SetupFlags, unsupportedFlags } from "./setup-flags.js";
import { runDashboardSetupBootstrap, runFreshSetup } from "./setup-fresh.js";
import { enableDreamingInConfig, runExistingSetupWizard } from "./setup-migrate.js";
import { setupOrganizationHost } from "./setup-organization.js";
import { parseSetupPlan, type SetupApplyContext, type SetupPlan, setupPlanJsonSchema } from "./setup-plan.js";
import { resolveCorePlugins, writeSetupCorePluginRegistry } from "./setup-plugins.js";
import { enforceSetupProtection, printSetupProtectionSummary } from "./setup-protection.js";
import { validateOllamaModelNonInteractive } from "./setup-providers.js";
import {
	detectPreferredOpenClawWorkspace,
	EXTRACTION_PROVIDER_CHOICES,
	failSetupValidation,
	hasExistingAgentState,
	hasExistingInteractiveSetupState,
	readErr,
	readRecord,
	readString,
} from "./setup-shared.js";
import type { SetupDeps, SetupWizardOptions } from "./setup-types.js";
import { promptTelemetryConsent } from "./telemetry-consent.js";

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

function scaffoldIdentityIfNeeded(
	basePath: string,
	identityMode: IdentityMode,
	previousMode: ResolvedIdentityMode,
): void {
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

function loadPlanFromOptions(options: SetupWizardOptions): SetupPlan {
	if (options.file && typeof options.json === "string") {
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
		raw = String(options.json);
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
function applyContext(
	basePath: string,
	existing: SetupDetection,
	flags: SetupFlags,
	plan: SetupPlan,
	environment: ExtractionEnvironment,
): SetupApplyContext {
	return {
		basePath,
		existingAgentsDir: existing.agentsDir,
		nonInteractive: true,
		allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
		createLocalBackup: flags.createLocalBackup === true,
		availableExtractionProviders: environment.availableProviders,
		acpxBin: environment.acpxBin,
		openclawConfigCount: plan.harnesses.includes("openclaw")
			? new OpenClawConnector().getDiscoveredConfigPaths().length
			: 0,
		openDashboard: flags.openDashboard === true,
	};
}

export async function setupWizard(options: SetupWizardOptions, deps: SetupDeps): Promise<void> {
	if (options.schema) {
		console.log(JSON.stringify(setupPlanJsonSchema(), null, 2));
		return;
	}
	const flags = decodeSetupFlags(options);
	if (options.host) return setupOrganizationHost(options, deps);
	if (options.file || typeof options.json === "string") return applyPlan(options, flags, deps);
	if (flags.dryRun) {
		const log = console.log;
		console.log = console.error;
		try {
			await applyFlags(options, flags, deps);
		} finally {
			console.log = log;
		}
		return;
	}
	if (flags.nonInteractive) return applyFlags(options, flags, deps);
	if (!process.stdin.isTTY) {
		failSetupValidation(
			"signet setup is interactive and requires a TTY.",
			"For headless use, pass --non-interactive with explicit flags, or --file/--json with a setup plan (see --schema).",
		);
	}
	const basePath = deps.normalizeAgentPath(flags.path ?? deps.AGENTS_DIR);
	const existing = deps.detectExistingSetup(basePath);
	refuseIncompleteV2Workspace(basePath);
	const hasExistingState = hasExistingInteractiveSetupState(existing);
	if (hasExistingState) {
		const refused = unsupportedFlags(options, "reopen");
		if (refused.length)
			throw new Error(
				`${refused.join(", ")} cannot change an existing workspace here. Use --non-interactive to apply supported flags to an existing workspace, or run signet setup to open its settings.`,
			);
	}
	console.log(deps.signetBanner());
	console.log(chalk.dim(`  Workspace: ${basePath}`));
	let shouldStartLocalDaemon = hasExistingState;
	if (!existing.agentYaml && !existing.configYaml && hasExistingState) {
		await runExistingSetupWizard(basePath, existing, {}, deps, flags);
		await promptTelemetryConsent(basePath);
		return;
	}
	if (!existing.agentYaml && !existing.configYaml && !existing.memoryDb) {
		const bootstrapClient = createDaemonClient(deps.DEFAULT_PORT, basePath);
		if (!flags.remoteUrl && bootstrapClient.localWorkspace) {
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
		if (unsupportedFlags(options, "dashboard").length > 0) {
			refuseUnsupportedFlags(options, "fresh");
			await applyFreshFlags(basePath, existing, { ...flags, nonInteractive: true, openDashboard: false }, deps);
		} else {
			await runDashboardSetupBootstrap(
				basePath,
				{
					allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
					createLocalBackup: flags.createLocalBackup === true,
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

async function applyPlan(options: SetupWizardOptions, flags: SetupFlags, deps: SetupDeps): Promise<void> {
	refuseUnsupportedFlags(options, "plan");
	const loaded = loadPlanFromOptions(options);
	const plan = { ...loaded, gitEnabled: loaded.gitEnabled && !flags.skipGit };
	if (flags.dryRun) {
		console.log(JSON.stringify(plan, null, 2));
		return;
	}
	const basePath = deps.normalizeAgentPath(flags.path ?? deps.AGENTS_DIR);
	const existing = deps.detectExistingSetup(basePath);
	refuseIncompleteV2Workspace(basePath);
	if (hasExistingAgentState(existing)) {
		failSetupValidation(
			`An existing Signet installation was found at ${basePath}.`,
			"--file/--json performs a fresh setup. To reconfigure an existing install, run the interactive wizard or use --non-interactive with supported flags.",
		);
	}
	await runFreshSetup(plan, applyContext(basePath, existing, flags, plan, await probeExtractionEnvironment()), deps);
}

async function applyFlags(options: SetupWizardOptions, flags: SetupFlags, deps: SetupDeps): Promise<void> {
	console.log(deps.signetLogo());
	console.log();
	let basePath = deps.normalizeAgentPath(flags.path ?? deps.AGENTS_DIR);
	if (!flags.path && !hasExistingAgentState(deps.detectExistingSetup(basePath)))
		basePath = detectPreferredOpenClawWorkspace(basePath, deps) ?? basePath;
	const existing = deps.detectExistingSetup(basePath);
	refuseIncompleteV2Workspace(basePath);

	console.log(chalk.dim("  Running in non-interactive mode"));
	if (!flags.path && basePath !== deps.AGENTS_DIR) {
		console.log(chalk.dim(`  Using detected OpenClaw workspace: ${basePath}`));
	}
	console.log();

	if (!hasExistingAgentState(existing)) {
		refuseUnsupportedFlags(options, "fresh");
		return applyFreshFlags(basePath, existing, flags, deps);
	}
	const installed = existing.memoryDb && existing.agentYaml;
	refuseUnsupportedFlags(options, installed ? "installed" : "adopt");
	const config = existing.agentYaml ? readManifest(basePath) : {};
	return installed
		? applyInstalledFlags(basePath, config, flags, deps)
		: applyAdoptFlags(basePath, existing, config, flags, deps);
}

function readManifest(basePath: string): Record<string, unknown> {
	const path = join(basePath, "agent.yaml");
	const text = readFileSync(path, "utf-8");
	try {
		return text.trim() ? parseRuntimeYaml(text) : {};
	} catch (error) {
		failSetupValidation(
			`Could not read ${path}: ${readErr(error)}.`,
			"Nothing was changed. Fix the file, then run setup again.",
		);
	}
}

async function applyInstalledFlags(
	basePath: string,
	config: Record<string, unknown>,
	flags: SetupFlags,
	deps: SetupDeps,
): Promise<void> {
	console.log(chalk.green("  ✓ Existing Signet installation detected"));
	console.log(chalk.dim(`    ${basePath}`));
	console.log();

	const protection = await enforceSetupProtection({
		basePath,
		nonInteractive: true,
		allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
		createLocalBackup: flags.createLocalBackup === true,
	});
	const previousMode = resolveIdentityModeFromConfig(config);
	if (flags.identityMode || flags.dreamingEnabled || flags.signetSecretsEnabled === false) {
		const capabilities = readRecord(config.capabilities);
		writeFileSync(
			join(basePath, "agent.yaml"),
			formatYaml({
				...(flags.dreamingEnabled ? enableDreamingInConfig(config) : config),
				capabilities: {
					...capabilities,
					...(flags.signetSecretsEnabled === false
						? { secrets: { ...readRecord(capabilities.secrets), enabled: false } }
						: {}),
					...(flags.identityMode
						? { identity: { ...readRecord(capabilities.identity), mode: flags.identityMode } }
						: {}),
				},
			}),
		);
	}
	if (flags.identityMode) scaffoldIdentityIfNeeded(basePath, flags.identityMode, previousMode);

	if (flags.signetSecretsEnabled !== undefined || flags.graphiqEnabled !== undefined)
		writeSetupCorePluginRegistry(basePath, resolveCorePlugins(basePath, flags));
	if (flags.graphiqEnabled) await installGraphiqPlugin({ agentsDir: basePath });
	else if (flags.graphiqEnabled === false) disableGraphiqState(basePath);

	if (flags.identityMode === "off" && previousMode === "managed") {
		const affected = new Set([
			...(await deps.detectedHarnesses()),
			...(deps.loadConfiguredHarnesses?.(basePath) ?? []),
		]);
		for (const harness of affected) {
			try {
				await deps.configureHarnessHooks(harness, basePath);
			} catch {}
		}
	}
	for (const harness of flags.harnesses ?? []) {
		try {
			await deps.configureHarnessHooks(harness, basePath);
		} catch (error) {
			console.warn(chalk.yellow(`  ⚠ Could not configure ${harness}: ${readErr(error)}`));
		}
	}

	const remoteUrl = readString(readRecord(config.daemon).url);
	if (!remoteUrl && !(await deps.isDaemonRunning())) {
		const spinner = ora("Starting daemon...").start();
		if (await deps.startDaemon(basePath)) spinner.succeed("Daemon started");
		else spinner.fail("Failed to start daemon");
	}
	if (flags.openDashboard) await openSetupDashboard(basePath, remoteUrl, "dashboard", deps);
	printSetupProtectionSummary(protection);
}

async function applyAdoptFlags(
	basePath: string,
	existing: SetupDetection,
	config: Record<string, unknown>,
	flags: SetupFlags,
	deps: SetupDeps,
): Promise<void> {
	console.log(
		chalk.cyan(
			existing.identityFiles.length > 0 ? "  Detected existing agent identity" : "  Detected existing workspace data",
		),
	);
	console.log(chalk.dim(`    ${basePath}`));
	console.log();
	console.log(chalk.bold("  Signet will:"));
	console.log(chalk.dim("    1. Create agent.yaml while preserving existing workspace data"));
	console.log(chalk.dim("    2. Preserve existing memory and transcript data for migration"));
	console.log(chalk.dim("    3. Sync built-in skills + unify external skill sources"));
	console.log(chalk.dim(`    4. Install connectors for ${flags.harnesses?.join(", ") ?? "detected harnesses"}`));
	console.log(chalk.dim("    5. Keep all existing files unchanged"));
	console.log();

	const environment = await probeExtractionEnvironment();
	const defaults: SetupFlags = existing.agentYaml
		? legacyExtraction(config, flags)
		: {
				embeddingProvider: flags.embeddingProvider ?? "native",
				extractionProvider: flags.extractionProvider ?? inferExtractionProvider(flags, environment),
			};
	await runExistingSetupWizard(basePath, existing, config, deps, { ...flags, ...defaults }, environment);
}

function legacyExtraction(config: Record<string, unknown>, flags: SetupFlags): SetupFlags {
	if (flags.extractionProvider || Object.hasOwn(config, "inference")) return {};
	const pipeline = readRecord(readRecord(config.memory).pipelineV2);
	const extraction = readRecord(pipeline.extraction);
	const extractionProvider = EXTRACTION_PROVIDER_CHOICES.find(
		(provider) => provider === (readString(pipeline.extractionProvider) ?? extraction.provider),
	);
	if (!extractionProvider || extractionProvider === "none") return {};
	const model = flags.extractionModel ?? readString(pipeline.extractionModel) ?? readString(extraction.model);
	const endpoint =
		flags.extractionEndpoint ??
		readString(pipeline.extractionEndpoint) ??
		readString(pipeline.extractionBaseUrl) ??
		readString(extraction.endpoint) ??
		readString(extraction.base_url);
	return {
		extractionProvider,
		extractionModel: model ?? undefined,
		extractionEndpoint: extractionProvider === "openai-compatible" ? (endpoint ?? undefined) : flags.extractionEndpoint,
	};
}

async function applyFreshFlags(
	basePath: string,
	existing: SetupDetection,
	flags: SetupFlags,
	deps: SetupDeps,
): Promise<void> {
	const environment = await probeExtractionEnvironment();
	const plan = compileFreshPlan(flags, environment, {
		plugins: resolveCorePlugins(basePath, flags),
		gitEnabled: deps.isGitRepo(basePath) || !flags.skipGit,
	});
	if (flags.dryRun) {
		process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
		return;
	}
	if (plan.embeddingProvider === "ollama") {
		const ollama = await validateOllamaModelNonInteractive(plan.embeddingModel);
		if (!ollama.available || !ollama.modelInstalled) {
			console.log(chalk.yellow(`  ⚠ ${ollama.error ?? "Ollama embedding model not available"}`));
			console.log(
				chalk.yellow(
					"  Keeping embedding provider 'ollama'; setup will continue, but embeddings stay unavailable until Ollama is reachable and the model is installed.",
				),
			);
			console.log(chalk.dim("  Run 'signet doctor' after fixing Ollama, or rerun 'signet setup'."));
		}
	}
	await runFreshSetup(plan, applyContext(basePath, existing, flags, plan, environment), deps);
}
