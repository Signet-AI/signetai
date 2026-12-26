import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { confirm } from "../lib/prompts.js";
import {
	IDENTITY_PRESETS,
	type IdentityPresetName,
	type SkillsResult,
	CURRENT_CONFIG_VERSION,
	createFreshWorkspaceV2,
	disableGraphiqState,
	formatYaml,
	hasExistingWorkspaceState,
	resolveIdentityModeFromConfig,
	resolvePrimaryPackageManager,
	resolveWorkspaceLayout,
	unifySkills,
} from "@signet/core";
import { isWorkspaceInUse, offlineCoreOptions, openOfflineCoreHost } from "../lib/offline-core.js";
import type { ImportResult } from "../lib/import-log.js";
import { readNetworkMode } from "@signet/core";
import chalk from "chalk";
import ora from "ora";
import { daemonAccessLines } from "../lib/network.js";
import type { SetupDetection } from "../lib/setup-detection.js";

import { installGraphiqPlugin } from "./graphiq.js";
import { type ExtractionEnvironment, resolveEmbedding, resolveExtraction } from "./setup-compile.js";
import { openSetupDashboard } from "./setup-dashboard.js";
import type { SetupFlags } from "./setup-flags.js";
import { ensureGitRepo } from "./setup-fresh.js";
import { applySetupInferenceRoute, buildSetupInference, buildSetupPipeline } from "./setup-pipeline.js";
import { resolveCorePlugins, writeSetupCorePluginRegistry } from "./setup-plugins.js";
import { enforceSetupProtection, printSetupProtectionSummary, refreshSnapshotProtection } from "./setup-protection.js";
import {
	EMBEDDING_PROVIDER_CHOICES,
	SETUP_HARNESS_CHOICES,
	failSetupValidation,
	formatDetectionSummary,
	readErr,
	readHarnesses,
	readRecord,
	readString,
} from "./setup-shared.js";
import { withSetupPrompt } from "./setup-terminal.js";
import { installGitignore } from "./sync.js";
import type { SetupDeps } from "./setup-types.js";

const RETIRED_PIPELINE_KEYS = [
	"synthesis",
	"writeGate",
	"durability",
	"writeGateEnabled",
	"writeGateThreshold",
	"writeGateContinuityDiscount",
] as const;

const RETIRED_ROUTING_KEYS = [
	"extractionProvider",
	"extractionModel",
	"extractionEndpoint",
	"extractionBaseUrl",
	"extractionFallbackProvider",
	"extractionCommand",
	"allowRemoteProviders",
] as const;

const RETIRED_EXTRACTION_KEYS = [
	"provider",
	"model",
	"endpoint",
	"baseUrl",
	"base_url",
	"fallbackProvider",
	"command",
	"allowRemoteProviders",
] as const;

const MIGRATABLE_LEGACY_PROVIDERS = new Set([
	"acpx",
	"anthropic",
	"claude-code",
	"codex",
	"llama-cpp",
	"ollama",
	"openai-compatible",
	"openrouter",
	"opencode",
	"kimi",
]);

function canRemoveLegacyRouting(provider: unknown): boolean {
	const value = typeof provider === "string" ? provider.trim() : "";
	return value === "" || value === "none" || MIGRATABLE_LEGACY_PROVIDERS.has(value);
}

function removeRetiredPipelineSettings(pipeline: Record<string, unknown>): Record<string, unknown> {
	const cleaned = { ...pipeline };
	const flatProvider = cleaned.extractionProvider;
	const preserveFlatRouting = !canRemoveLegacyRouting(flatProvider);
	for (const key of RETIRED_PIPELINE_KEYS) {
		Reflect.deleteProperty(cleaned, key);
	}
	for (const key of RETIRED_ROUTING_KEYS) {
		if (preserveFlatRouting && key !== "allowRemoteProviders") continue;
		Reflect.deleteProperty(cleaned, key);
	}

	const extraction = readRecord(cleaned.extraction);
	const preserveNestedRouting = !canRemoveLegacyRouting(extraction.provider);
	for (const key of RETIRED_EXTRACTION_KEYS) {
		if (preserveNestedRouting && key !== "allowRemoteProviders") continue;
		Reflect.deleteProperty(extraction, key);
	}
	if (Object.keys(extraction).length > 0) {
		cleaned.extraction = extraction;
	} else {
		Reflect.deleteProperty(cleaned, "extraction");
	}
	return cleaned;
}

function mergeDreamingMemory(
	existingMemory: Record<string, unknown>,
	basePipeline: unknown,
	overridePipeline: unknown,
): Record<string, unknown> {
	const base = readRecord(basePipeline);
	const override = readRecord(overridePipeline);
	return {
		...existingMemory,
		dreaming: { ...readRecord(existingMemory.dreaming), enabled: true },
		pipelineV2: {
			...base,
			...override,
			enabled: true,
			graph: { ...readRecord(base.graph), ...readRecord(override.graph) },
			reranker: { ...readRecord(base.reranker), ...readRecord(override.reranker) },
			autonomous: {
				...readRecord(base.autonomous),
				...readRecord(override.autonomous),
			},
		},
	};
}

export function enableDreamingInConfig(existingConfig: Record<string, unknown>): Record<string, unknown> {
	const existingMemory = readRecord(existingConfig.memory);
	const existingPipeline = removeRetiredPipelineSettings(readRecord(existingMemory.pipelineV2));
	const pipelineDefaults = buildSetupPipeline("none", true);
	return {
		...existingConfig,
		memory: mergeDreamingMemory(existingMemory, pipelineDefaults, existingPipeline),
	};
}

function identitySection(preset: IdentityPresetName): Record<string, unknown> {
	const { startup, special } = IDENTITY_PRESETS[preset];
	return { preset, startup: { load: startup }, special };
}

function applyGivenFlags(config: Record<string, unknown>, flags: SetupFlags): void {
	for (const key of ["name", "description"] as const) {
		const value = flags[key];
		if (value === undefined) continue;
		config.agent = { ...readRecord(config.agent), [key]: value };
		if (Object.hasOwn(config, key)) config[key] = value;
	}
	if (flags.networkMode) config.network = { ...readRecord(config.network), mode: flags.networkMode };
	if (flags.remoteUrl) config.daemon = { ...readRecord(config.daemon), url: flags.remoteUrl };
	if (flags.harnesses) config.harnesses = [...new Set([...readHarnesses(config.harnesses), ...flags.harnesses])];
	if (flags.identityPreset) config.identity = identitySection(flags.identityPreset);
	if (flags.embeddingProvider || flags.embeddingModel) {
		const existing = readRecord(config.embedding);
		const current = EMBEDDING_PROVIDER_CHOICES.find((provider) => provider === existing.provider);
		const provider = flags.embeddingProvider ?? current ?? "native";
		config.embedding =
			provider === "none"
				? { provider }
				: { ...(provider === current ? existing : {}), ...resolveEmbedding(provider, flags.embeddingModel) };
	}
}

export async function runExistingSetupWizard(
	basePath: string,
	detection: SetupDetection,
	existingConfig: Record<string, unknown>,
	deps: SetupDeps,
	flags: SetupFlags = {},
	environment: ExtractionEnvironment = { availableProviders: [] },
): Promise<void> {
	if (isWorkspaceInUse(basePath))
		failSetupValidation(
			`A Signet daemon is using ${basePath}, and setup must open its database.`,
			`Nothing was changed. Run signet daemon stop --path ${basePath}, then run setup again.`,
		);
	const identityMode = flags.identityMode ?? resolveIdentityModeFromConfig(existingConfig);
	if (flags.identityPreset && identityMode !== "managed")
		failSetupValidation("--identity-preset requires --identity-mode managed.", "Nothing was changed.");
	const detectedHarnesses = await deps.detectedHarnesses();
	const configuredHarnesses = readHarnesses(existingConfig.harnesses);
	const harnesses = flags.harnesses ?? [
		...new Set([...detectedHarnesses, ...SETUP_HARNESS_CHOICES.filter((id) => configuredHarnesses.includes(id))]),
	];
	const requested: Record<string, unknown> = { ...existingConfig };
	applyGivenFlags(requested, flags);
	const extraction = resolveExtraction(flags.extractionProvider ?? "none", flags, harnesses, environment);
	const remoteUrl = readString(readRecord(requested.daemon).url);
	const configuredSecrets = readRecord(readRecord(existingConfig.capabilities).secrets).enabled;
	const { signetSecretsEnabled, graphiqEnabled } = resolveCorePlugins(basePath, {
		signetSecretsEnabled:
			flags.signetSecretsEnabled ?? (typeof configuredSecrets === "boolean" ? configuredSecrets : undefined),
		graphiqEnabled: flags.graphiqEnabled,
	});
	const dreamingEnabled =
		flags.dreamingEnabled === true || readRecord(readRecord(existingConfig.memory).dreaming).enabled === true;

	console.log(formatDetectionSummary(detection, detectedHarnesses));
	console.log();
	const spinner = ora("Setting up Signet for existing workspace...").start();
	let graphiqInstalled = false;

	try {
		const templatesDir = deps.getTemplatesDir();
		if (flags.nonInteractive === true && flags.allowUnprotectedWorkspace !== true && flags.createLocalBackup !== true) {
			await enforceSetupProtection({
				basePath,
				nonInteractive: true,
				allowUnprotectedWorkspace: false,
				createLocalBackup: false,
			});
		}

		if (!existsSync(basePath)) {
			mkdirSync(basePath, { recursive: true });
		}
		if (!hasExistingWorkspaceState(basePath)) {
			createFreshWorkspaceV2(basePath);
		}

		spinner.text = "Syncing built-in skills...";
		deps.syncBuiltinSkills(deps.getSkillsSourceDir(), basePath);

		spinner.text = "Creating agent manifest...";
		const now = new Date().toISOString();
		let agentName = readString(requested.name) ?? readString(readRecord(requested.agent).name);
		const identityPath = join(basePath, "IDENTITY.md");
		if (!agentName && existsSync(identityPath)) {
			try {
				const content = readFileSync(identityPath, "utf-8");
				const nameMatch = content.match(/^#\s*(.+)$/m);
				if (nameMatch) {
					agentName = nameMatch[1].trim();
				}
			} catch {}
		}
		agentName ??= "My Agent";

		const packageManager = resolvePrimaryPackageManager({ agentsDir: basePath, env: process.env });
		const config: Record<string, unknown> = {
			version: 1,
			configVersion: CURRENT_CONFIG_VERSION,
			schema: "signet/v1",
			capabilities: {
				memory: { enabled: true, autoInject: true, memoryHead: true },
				secrets: { enabled: signetSecretsEnabled },
				identity: { mode: identityMode },
			},
			agent: {
				name: agentName,
				description: "Personal AI assistant",
				created: now,
				updated: now,
			},
			network: {
				mode: "localhost",
			},
			harnesses,
			install: {
				primary_package_manager: packageManager.family,
				source: packageManager.source,
			},
			memory: {
				database: relative(basePath, resolveWorkspaceLayout(basePath).database),
				session_budget: 2000,
				decay_rate: 0.95,
			},
			search: {
				top_k: 20,
				min_score: 0.3,
				rehearsal_enabled: true,
			},
		};

		if (identityMode === "managed") config.identity = identitySection("openclaw");
		applyGivenFlags(config, flags);

		const memory = readRecord(config.memory);
		if (flags.extractionProvider) {
			memory.pipelineV2 = buildSetupPipeline(flags.extractionProvider, flags.dreamingEnabled === true);
			const inference = buildSetupInference(
				flags.extractionProvider,
				extraction.model,
				harnesses,
				environment.availableProviders,
				environment.acpxBin,
				extraction.endpoint,
			);
			applySetupInferenceRoute(config, inference);
		}
		if (dreamingEnabled) {
			memory.dreaming = { enabled: true };
			memory.pipelineV2 = buildSetupPipeline(flags.extractionProvider ?? "none", true);
		}
		config.memory = memory;

		const agentYamlPath = join(basePath, "agent.yaml");
		if (existsSync(agentYamlPath)) {
			const existingCapabilities = readRecord(existingConfig.capabilities);
			const existingSearch = readRecord(existingConfig.search);
			const updatedConfig: Record<string, unknown> = {
				...requested,
				search: {
					...existingSearch,
					rehearsal_enabled:
						typeof existingSearch.rehearsal_enabled === "boolean" ? existingSearch.rehearsal_enabled : true,
				},
				capabilities: {
					...existingCapabilities,
					memory: { enabled: true, autoInject: true, memoryHead: true, ...readRecord(existingCapabilities.memory) },
					secrets: { ...readRecord(existingCapabilities.secrets), enabled: signetSecretsEnabled },
					identity: { ...readRecord(existingCapabilities.identity), mode: identityMode },
				},
			};
			if (flags.extractionProvider) {
				if (Object.hasOwn(config, "inference")) {
					updatedConfig.inference = config.inference;
				} else {
					applySetupInferenceRoute(updatedConfig, undefined);
				}
			}
			if (dreamingEnabled) {
				const existingMemory = { ...readRecord(existingConfig.memory) };
				Reflect.deleteProperty(existingMemory, "synthesis");
				const existingPipeline = removeRetiredPipelineSettings(readRecord(existingMemory.pipelineV2));
				const pipelineDefaults = buildSetupPipeline(flags.extractionProvider ?? "none", true);
				updatedConfig.memory = mergeDreamingMemory(existingMemory, existingPipeline, pipelineDefaults);
			} else {
				const existingMemory = { ...readRecord(existingConfig.memory) };
				Reflect.deleteProperty(existingMemory, "synthesis");
				if (Object.hasOwn(existingMemory, "pipelineV2")) {
					const existingPipeline = removeRetiredPipelineSettings(readRecord(existingMemory.pipelineV2));
					if (Object.keys(existingPipeline).length > 0) {
						existingMemory.pipelineV2 = existingPipeline;
					} else {
						Reflect.deleteProperty(existingMemory, "pipelineV2");
					}
				}
				updatedConfig.memory = existingMemory;
			}
			writeFileSync(agentYamlPath, formatYaml(updatedConfig));
		} else {
			writeFileSync(agentYamlPath, formatYaml(config));
		}

		writeSetupCorePluginRegistry(basePath, { signetSecretsEnabled, graphiqEnabled });
		if (graphiqEnabled) {
			spinner.stop();
			graphiqInstalled = await installGraphiqPlugin({ agentsDir: basePath });
			spinner.start("Continuing Signet setup...");
		} else {
			disableGraphiqState(basePath);
		}

		const agentsPath = join(basePath, "AGENTS.md");
		if (identityMode === "managed" && !existsSync(agentsPath)) {
			const agentsTemplate = join(templatesDir, "AGENTS.md.template");
			if (existsSync(agentsTemplate)) {
				const content = readFileSync(agentsTemplate, "utf-8").replace(/\{\{AGENT_NAME\}\}/g, agentName);
				writeFileSync(agentsPath, content);
			} else {
				writeFileSync(
					agentsPath,
					`# ${agentName}\n\nThis is your agent identity file. Define your agent's personality, capabilities,\nand behaviors here. This file is shared across all your AI tools.\n`,
				);
			}
		}

		const { startup, special } = IDENTITY_PRESETS[flags.identityPreset ?? "openclaw"];
		for (const { path: name } of identityMode === "managed" ? [...startup, ...special] : []) {
			const path = join(basePath, name);
			const template = join(templatesDir, `${name}.template`);
			if (existsSync(path) || !existsSync(template)) continue;
			writeFileSync(path, readFileSync(template, "utf-8").replace(/\{\{AGENT_NAME\}\}/g, agentName));
		}

		spinner.text = "Initializing database...";
		const dbPath = resolveWorkspaceLayout(basePath).database;
		mkdirSync(dirname(dbPath), { recursive: true });
		const hostOptions = offlineCoreOptions(basePath, "write", "refuse");
		const host = await openOfflineCoreHost(hostOptions);
		let importResult: ImportResult | null = null;
		try {
			const migration = await host.initialize(new Date().toISOString());
			spinner.text = `Database schema initialized (${migration.fromVersion} → ${migration.toVersion})`;
			if (detection.hasMemoryDir && detection.memoryLogCount > 0) {
				spinner.text = `Importing ${detection.memoryLogCount} memory logs...`;
				try {
					const { importMemoryLogs } = await import("../lib/import-log.js");
					importResult = await importMemoryLogs(basePath, host, {
						agentId: "default",
						authorUserId: null,
						principal: hostOptions.principal,
					});
				} catch (error) {
					console.warn(`\n  ⚠ Schema initialization committed; memory import warning: ${readErr(error)}`);
				}
			}
		} finally {
			await host.close();
		}
		let protection = await withSetupPrompt(spinner, () =>
			enforceSetupProtection({
				basePath,
				nonInteractive: flags.nonInteractive === true,
				allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
				createLocalBackup: flags.createLocalBackup === true,
			}),
		);

		let skillsResult: SkillsResult | null = null;
		spinner.text = "Unifying skills...";
		try {
			skillsResult = await unifySkills(basePath, {
				registries: [
					detectedHarnesses.includes("opencode")
						? { path: join(homedir(), ".config", "opencode", "skills"), harness: "opencode", symlink: true }
						: null,
				].filter((entry): entry is { path: string; harness: string; symlink: boolean } => entry !== null),
			});
		} catch (err) {
			console.warn(`\n  ⚠ Skills unification warning: ${readErr(err)}`);
		}

		spinner.text = "Configuring harness connectors...";
		const connectedHarnesses: string[] = [];
		for (const harness of harnesses) {
			try {
				await deps.configureHarnessHooks(harness, basePath);
				connectedHarnesses.push(harness);
			} catch (err) {
				console.warn(`\n  ⚠ Could not configure ${harness}: ${readErr(err)}`);
			}
		}

		installGitignore(templatesDir, basePath);

		const gitEnabled = !flags.skipGit && (await ensureGitRepo(basePath, deps));

		if (protection.state === "snapshot") {
			spinner.text = "Refreshing workspace snapshot...";
			protection = await refreshSnapshotProtection(basePath, protection);
		}

		let committed = false;
		if (gitEnabled) {
			const date = new Date().toISOString().split("T")[0];
			committed = await deps.gitAddAndCommit(basePath, `${date}_signet-setup`);
		}

		if (!remoteUrl) spinner.text = "Starting daemon...";
		const daemonStarted = !remoteUrl && (await deps.startDaemon(basePath));

		spinner.succeed(chalk.green("Signet setup complete!"));
		console.log();
		console.log(
			chalk.dim(
				identityMode === "managed"
					? "  Your existing identity files are now managed by Signet."
					: "  Signet is set up for memory, recall, sources, and secrets without managing identity.",
			),
		);
		console.log(chalk.dim(`    ${basePath}`));
		console.log();
		console.log(chalk.dim("  Core plugins:"));
		console.log(
			chalk.dim(
				`    ${signetSecretsEnabled ? "✓" : "○"} Signet Secrets ${signetSecretsEnabled ? "enabled" : "installed but disabled"}`,
			),
		);
		console.log(
			chalk.dim(`    ${graphiqInstalled ? "✓" : "○"} GraphIQ ${graphiqInstalled ? "enabled" : "not installed"}`),
		);
		console.log();

		if (importResult && importResult.imported > 0) {
			console.log(chalk.dim(`  Memory logs imported: ${importResult.imported} entries`));
			if (importResult.skipped > 0) {
				console.log(chalk.dim(`    (${importResult.skipped} skipped)`));
			}
		}

		if (skillsResult && (skillsResult.imported > 0 || skillsResult.symlinked > 0)) {
			console.log(
				chalk.dim(`  Skills unified: ${skillsResult.imported} imported, ${skillsResult.symlinked} symlinked`),
			);
		}

		if (connectedHarnesses.length > 0) {
			console.log();
			console.log(chalk.dim("  Connectors installed for:"));
			for (const harness of connectedHarnesses) {
				console.log(chalk.dim(`    ✓ ${harness}`));
			}
		}

		if (remoteUrl) {
			console.log();
			console.log(chalk.green(`  Remote daemon configured (not verified): ${remoteUrl}`));
		}
		if (daemonStarted) {
			console.log();
			console.log(chalk.green("  ● Daemon running"));
			for (const line of daemonAccessLines(deps.DEFAULT_PORT, readNetworkMode(requested))) {
				console.log(chalk.dim(`    ${line}`));
			}
		}

		if (committed) {
			console.log(chalk.dim("  ✓ Changes committed to git"));
		}

		console.log();
		printSetupProtectionSummary(protection);
		console.log();
		const shouldOpenDashboard =
			flags.nonInteractive === true
				? flags.openDashboard === true
				: await withSetupPrompt(spinner, () => confirm({ message: "Open the dashboard?", default: true }));
		if (shouldOpenDashboard)
			await openSetupDashboard(basePath, remoteUrl, flags.nonInteractive === true ? "dashboard" : "setup", deps);

		console.log();
		if (identityMode === "managed") {
			console.log(chalk.cyan("  → Next step: Say '/onboarding' to personalize your agent"));
			console.log(chalk.dim("    This will walk you through setting up your agent's personality,"));
			console.log(chalk.dim("    communication style, and your preferences."));
		} else {
			console.log(chalk.cyan("  → Next step: Use `signet remember` or configure harness memory hooks"));
			console.log(chalk.dim("    Signet will manage memory, recall, sources, and secrets without owning identity."));
		}
		if (protection.state === "bypass") {
			console.log(chalk.red("    Backup warning: this workspace is still unprotected."));
		}
	} catch (err) {
		spinner.fail(chalk.red("Setup failed"));
		console.error(err);
		process.exit(1);
	}
}
