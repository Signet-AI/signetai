import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { confirm } from "@inquirer/prompts";
import {
	type IdentityMode,
	type ImportResult,
	type SkillsResult,
	createFreshWorkspaceV2,
	disableGraphiqState,
	formatYaml,
	hasExistingWorkspaceState,
	resolvePrimaryPackageManager,
	resolveWorkspaceLayout,
	unifySkills,
} from "@signet/core";
import { offlineCoreOptions, openOfflineCoreHost } from "../lib/offline-core.js";
import type { ImportLogRunner } from "@signet/core-binding";
import { createHash } from "node:crypto";
import { readNetworkMode } from "@signet/core";
import chalk from "chalk";
import ora from "ora";
import { daemonAccessLines } from "../lib/network.js";
import { createDaemonClient } from "../lib/daemon.js";
import type { SetupDetection } from "../lib/setup-detection.js";
import { openDashboardWithDesktopFallback, openUrlWithFallback } from "../lib/open-url.js";
import { isDesktopWorkspacePath } from "../lib/workspace.js";

import { installGraphiqPlugin } from "./graphiq.js";
import {
	applySetupInferenceRoute,
	buildSetupInference,
	buildSetupPipeline,
	defaultAcpxModel,
	defaultExtractionModel,
} from "./setup-pipeline.js";
import { writeSetupCorePluginRegistry } from "./setup-plugins.js";
import { enforceSetupProtection, printSetupProtectionSummary, refreshSnapshotProtection } from "./setup-protection.js";
import {
	type EmbeddingProviderChoice,
	type ExtractionProviderChoice,
	getEmbeddingDimensions,
	readErr,
	readHarnesses,
	readRecord,
	readString,
} from "./setup-shared.js";
import { withSetupPrompt } from "./setup-terminal.js";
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

export function detectedHarnessesForExistingSetup(
	detection: SetupDetection,
	configuredHarnessList: readonly string[],
): string[] {
	const detected: string[] = [];
	if (detection.harnesses.claudeCode) detected.push("claude-code");
	if (detection.harnesses.openclaw) detected.push("openclaw");
	if (detection.harnesses.opencode) detected.push("opencode");
	if (detection.harnesses.forge || configuredHarnessList.includes("forge")) detected.push("forge");
	if (detection.harnesses.codex) detected.push("codex");
	if (detection.harnesses.museCode) detected.push("muse-code");
	if (detection.harnesses.hermesAgent) detected.push("hermes-agent");
	if (detection.harnesses.gemini) detected.push("gemini");
	if (detection.harnesses.ohMyPi || configuredHarnessList.includes("oh-my-pi")) detected.push("oh-my-pi");
	if (detection.harnesses.pi || configuredHarnessList.includes("pi")) detected.push("pi");
	return detected;
}

export async function runExistingSetupWizard(
	basePath: string,
	detection: SetupDetection,
	existingConfig: Record<string, unknown>,
	deps: SetupDeps,
	options?: {
		nonInteractive?: boolean;
		openDashboard?: boolean;
		skipGit?: boolean;
		allowUnprotectedWorkspace?: boolean;
		createLocalBackup?: boolean;
		embeddingProvider?: EmbeddingProviderChoice;
		embeddingModel?: string;
		extractionProvider?: ExtractionProviderChoice;
		extractionModel?: string;
		extractionEndpoint?: string;
		availableExtractionProviders?: readonly ExtractionProviderChoice[];
		acpxBin?: string;
		dreamingEnabled?: boolean;
		signetSecretsEnabled?: boolean;
		graphiqEnabled?: boolean;
		identityMode?: IdentityMode;
	},
): Promise<void> {
	const spinner = ora("Setting up Signet for existing workspace...").start();
	const signetSecretsEnabled = options?.signetSecretsEnabled ?? true;
	const graphiqEnabled = options?.graphiqEnabled ?? false;
	const identityMode = options?.identityMode ?? "managed";
	const existingDreamingEnabled = readRecord(readRecord(existingConfig.memory).dreaming).enabled === true;
	const dreamingEnabled = options?.dreamingEnabled === true || existingDreamingEnabled;
	let graphiqInstalled = false;

	try {
		const templatesDir = deps.getTemplatesDir();
		if (
			options?.nonInteractive === true &&
			options.allowUnprotectedWorkspace !== true &&
			options.createLocalBackup !== true
		) {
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
		let agentName = "My Agent";
		const identityPath = join(basePath, "IDENTITY.md");
		if (existsSync(identityPath)) {
			try {
				const content = readFileSync(identityPath, "utf-8");
				const nameMatch = content.match(/^#\s*(.+)$/m);
				if (nameMatch) {
					agentName = nameMatch[1].trim();
				}
			} catch {}
		}

		const configuredHarnessList = readHarnesses(existingConfig.harnesses);
		const detectedHarnesses = detectedHarnessesForExistingSetup(detection, configuredHarnessList);
		const packageManager = resolvePrimaryPackageManager({ agentsDir: basePath, env: process.env });
		const existingAgent = readRecord(existingConfig.agent);

		const config: Record<string, unknown> = {
			version: 1,
			schema: "signet/v1",
			capabilities: {
				memory: { enabled: true, autoInject: true, memoryHead: true },
				secrets: { enabled: signetSecretsEnabled },
				identity: { mode: identityMode },
			},
			agent: {
				name: agentName,
				description:
					readString(existingConfig.description) ?? readString(existingAgent.description) ?? "Personal AI assistant",
				created: now,
				updated: now,
			},
			network: {
				mode: readNetworkMode(existingConfig),
			},
			harnesses: detectedHarnesses,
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

		if (identityMode === "managed") {
			config.identity = {
				preset: "openclaw",
				startup: {
					load: [
						{ path: "AGENTS.md", role: "operating_instructions", budget: 12000 },
						{ path: "SOUL.md", role: "persona", budget: 4000 },
						{ path: "IDENTITY.md", role: "agent_identity", budget: 2000 },
						{ path: "USER.md", role: "user_profile", budget: 6000 },
						{ path: "MEMORY.md", role: "working_memory", budget: 10000 },
					],
				},
				special: [
					{ path: "HEARTBEAT.md", kind: "heartbeat", role: "heartbeat_prompt", budget: 4000 },
					{ path: "BOOTSTRAP.md", kind: "bootstrap", role: "bootstrap_prompt", budget: 4000 },
				],
			};
		}

		if (options?.embeddingProvider && options.embeddingProvider !== "none") {
			const model =
				options.embeddingModel ||
				(options.embeddingProvider === "openai" ? "text-embedding-3-small" : "nomic-embed-text");
			config.embedding = {
				provider: options.embeddingProvider,
				model,
				dimensions: getEmbeddingDimensions(model),
			};
		}

		const memory = readRecord(config.memory);
		if (options?.extractionProvider) {
			const model =
				options.extractionModel ||
				(options.extractionProvider === "acpx"
					? defaultAcpxModel(detectedHarnesses, options.availableExtractionProviders)
					: defaultExtractionModel(options.extractionProvider));
			memory.pipelineV2 = buildSetupPipeline(options.extractionProvider, options.dreamingEnabled === true);
			const inference = buildSetupInference(
				options.extractionProvider,
				model,
				detectedHarnesses,
				options.availableExtractionProviders,
				options.acpxBin,
				options.extractionEndpoint,
			);
			applySetupInferenceRoute(config, inference);
		}
		if (dreamingEnabled) {
			memory.dreaming = { enabled: true };
			memory.pipelineV2 = buildSetupPipeline(options?.extractionProvider ?? "none", true);
		}
		config.memory = memory;

		const agentYamlPath = join(basePath, "agent.yaml");
		if (existsSync(agentYamlPath)) {
			const existingCapabilities = readRecord(existingConfig.capabilities);
			const existingSearch = readRecord(existingConfig.search);
			const updatedConfig: Record<string, unknown> = {
				...existingConfig,
				search: {
					...existingSearch,
					rehearsal_enabled:
						typeof existingSearch.rehearsal_enabled === "boolean" ? existingSearch.rehearsal_enabled : true,
				},
				capabilities: {
					...existingCapabilities,
					memory: { ...readRecord(existingCapabilities.memory), enabled: true, autoInject: true, memoryHead: true },
					secrets: { ...readRecord(existingCapabilities.secrets), enabled: signetSecretsEnabled },
					identity: { ...readRecord(existingCapabilities.identity), mode: identityMode },
				},
			};
			if (options?.extractionProvider) {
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
				const pipelineDefaults = buildSetupPipeline(options?.extractionProvider ?? "none", true);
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

		const docs =
			identityMode === "managed"
				? [
						{ name: "MEMORY.md", template: "MEMORY.md.template" },
						{ name: "SOUL.md", template: "SOUL.md.template" },
						{ name: "IDENTITY.md", template: "IDENTITY.md.template" },
						{ name: "USER.md", template: "USER.md.template" },
						{ name: "HEARTBEAT.md", template: "HEARTBEAT.md.template" },
						{ name: "BOOTSTRAP.md", template: "BOOTSTRAP.md.template" },
					]
				: [];

		for (const doc of docs) {
			const path = join(basePath, doc.name);
			if (existsSync(path)) {
				continue;
			}
			const template = join(templatesDir, doc.template);
			if (!existsSync(template)) {
				continue;
			}
			const content = readFileSync(template, "utf-8").replace(/\{\{AGENT_NAME\}\}/g, agentName);
			writeFileSync(path, content);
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
					const { runImportLog } = await import("../lib/import-log.js");
					const run: ImportLogRunner = runImportLog;
					importResult = { imported: 0, skipped: 0, errors: [] };
					for (const file of readdirSync(join(basePath, "memory")).filter(
						(name) => name.endsWith(".md") && !name.startsWith("TEMPLATE"),
					)) {
						const date = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(file)?.[1];
						if (!date) {
							importResult.skipped++;
							importResult.errors.push(`Invalid filename format (expected YYYY-MM-DD.md): ${file}`);
							continue;
						}
						try {
							const text = readFileSync(join(basePath, "memory", file), "utf-8");
							if (!text.trim()) {
								importResult.skipped++;
								continue;
							}
							const result = await run(host, {
								agentId: "default",
								authorUserId: "signet-import",
								file,
								date,
								text,
								sourceHash: createHash("sha256").update(text).digest("hex"),
								principal: hostOptions.principal,
							});
							importResult.imported += result.imported;
							importResult.skipped += result.skipped;
							importResult.errors.push(...result.errors);
						} catch (error) {
							importResult.skipped++;
							importResult.errors.push(`Failed to read file ${file}: ${readErr(error)}`);
						}
					}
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
				nonInteractive: options?.nonInteractive === true,
				allowUnprotectedWorkspace: options?.allowUnprotectedWorkspace === true,
				createLocalBackup: options?.createLocalBackup === true,
			}),
		);

		let skillsResult: SkillsResult | null = null;
		spinner.text = "Unifying skills...";
		try {
			skillsResult = await unifySkills(basePath, {
				registries: [
					detection.harnesses.opencode
						? { path: join(homedir(), ".config", "opencode", "skills"), harness: "opencode", symlink: true }
						: null,
				].filter((entry): entry is { path: string; harness: string; symlink: boolean } => entry !== null),
			});
		} catch (err) {
			console.warn(`\n  ⚠ Skills unification warning: ${readErr(err)}`);
		}

		spinner.text = "Configuring harness connectors...";
		const configuredHarnesses: string[] = [];
		for (const harness of detectedHarnesses) {
			try {
				await deps.configureHarnessHooks(harness, basePath);
				configuredHarnesses.push(harness);
			} catch (err) {
				console.warn(`\n  ⚠ Could not configure ${harness}: ${readErr(err)}`);
			}
		}

		const gitignoreSrc = join(templatesDir, "gitignore.template");
		const gitignoreDest = join(basePath, ".gitignore");
		if (existsSync(gitignoreSrc) && !existsSync(gitignoreDest)) {
			copyFileSync(gitignoreSrc, gitignoreDest);
		}

		let gitEnabled = false;
		if (options?.skipGit !== true) {
			if (!deps.isGitRepo(basePath)) {
				spinner.text = "Initializing git...";
				gitEnabled = await deps.gitInit(basePath);
			} else {
				gitEnabled = true;
			}
		}

		if (protection.state === "snapshot") {
			spinner.text = "Refreshing workspace snapshot...";
			protection = await refreshSnapshotProtection(basePath, protection);
		}

		let committed = false;
		if (options?.skipGit !== true && gitEnabled) {
			const date = new Date().toISOString().split("T")[0];
			committed = await deps.gitAddAndCommit(basePath, `${date}_signet-setup`);
		}

		spinner.text = "Starting daemon...";
		const daemonStarted = await deps.startDaemon(basePath);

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

		if (configuredHarnesses.length > 0) {
			console.log();
			console.log(chalk.dim("  Connectors installed for:"));
			for (const harness of configuredHarnesses) {
				console.log(chalk.dim(`    ✓ ${harness}`));
			}
		}

		if (daemonStarted) {
			console.log();
			console.log(chalk.green("  ● Daemon running"));
			for (const line of daemonAccessLines(deps.DEFAULT_PORT, readNetworkMode(config))) {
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
			options?.nonInteractive === true
				? options.openDashboard === true
				: await withSetupPrompt(spinner, () => confirm({ message: "Open the dashboard?", default: true }));
		if (shouldOpenDashboard) {
			const client = createDaemonClient(deps.DEFAULT_PORT, basePath);
			if (client.localWorkspace) {
				const status = await client.fetchDaemonResult<{ agentsDir: string }>("/api/status");
				if (!status.ok) {
					throw new Error(
						`Signet is not ready: ${status.error ?? status.reason}. Run signet doctor, then retry setup.`,
					);
				}
				if (status.data.agentsDir !== basePath) {
					throw new Error(
						"Another workspace is running at this address. Stop it or select its workspace before continuing setup.",
					);
				}
			}
			const destination = options?.nonInteractive === true ? "dashboard" : "setup";
			const url = `${client.url}${destination === "setup" ? "/#setup/personal" : ""}`;
			if (client.localWorkspace && isDesktopWorkspacePath(basePath)) {
				await openDashboardWithDesktopFallback(url, destination);
			} else {
				await openUrlWithFallback(url);
			}
		}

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
