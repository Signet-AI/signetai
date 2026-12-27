import { createDaemonClient } from "../lib/daemon.js";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { OpenClawConnector } from "@signet/connector-openclaw";
import {
	addObsidianSource,
	buildAgentMemoryConfig,
	CURRENT_CONFIG_VERSION,
	disableGraphiqState,
	formatYaml,
	resolvePrimaryPackageManager,
	createFreshWorkspaceV2,
	findExistingWorkspaceDatabase,
	resolveWorkspaceLayoutAs,
	WORKSPACE_LAYOUT_V2,
} from "@signet/core";
import { offlineCoreOptions, openOfflineCoreHost } from "../lib/offline-core.js";
import chalk from "chalk";
import ora from "ora";
import { daemonAccessLines } from "../lib/network.js";
import { openDashboardWithDesktopFallback, openUrlWithFallback } from "../lib/open-url.js";
import { isDesktopWorkspacePath } from "../lib/workspace.js";

import { installGraphiqPlugin } from "./graphiq.js";
import {
	applyAggregateRecallRoute,
	applySetupInferenceRoute,
	buildSetupAggregateRecall,
	buildSetupInference,
	buildSetupPipeline,
} from "./setup-pipeline.js";
import type { SetupApplyContext, SetupPlan } from "./setup-plan.js";
import { writeSetupCorePluginRegistry } from "./setup-plugins.js";
import { enforceSetupProtection, printSetupProtectionSummary, refreshSnapshotProtection } from "./setup-protection.js";
import { readErr, readRecord } from "./setup-shared.js";
import { withSetupPrompt } from "./setup-terminal.js";
import type { SetupDeps } from "./setup-types.js";

function assertNoExistingWorkspaceDatabase(basePath: string): void {
	const existingDatabase =
		findExistingWorkspaceDatabase(basePath) ?? resolveWorkspaceLayoutAs(basePath, WORKSPACE_LAYOUT_V2).database;
	if (existsSync(existingDatabase)) {
		throw new Error(`Refusing to replace an existing database at ${existingDatabase}.`);
	}
}

export async function runDashboardSetupBootstrap(
	basePath: string,
	options: {
		readonly allowUnprotectedWorkspace: boolean;
		readonly createLocalBackup: boolean;
		readonly organization?: boolean;
	},
	deps: Pick<SetupDeps, "getTemplatesDir">,
): Promise<void> {
	assertNoExistingWorkspaceDatabase(basePath);
	if (options.createLocalBackup) createFreshWorkspaceV2(basePath);
	let protection = await enforceSetupProtection({
		basePath,
		nonInteractive: true,
		allowUnprotectedWorkspace: options.allowUnprotectedWorkspace,
		createLocalBackup: options.createLocalBackup,
	});
	assertNoExistingWorkspaceDatabase(basePath);
	const workspaceLayout = createFreshWorkspaceV2(basePath);
	const gitignorePath = join(basePath, ".gitignore");
	const gitignoreSource = join(deps.getTemplatesDir(), "gitignore.template");
	if (!existsSync(gitignorePath) && existsSync(gitignoreSource)) copyFileSync(gitignoreSource, gitignorePath);
	if (existsSync(workspaceLayout.database)) {
		throw new Error(`Refusing to replace an existing database at ${workspaceLayout.database}.`);
	}
	mkdirSync(dirname(workspaceLayout.database), { recursive: true });
	writeSetupCorePluginRegistry(basePath, { signetSecretsEnabled: true });
	writeFileSync(workspaceLayout.database, "", { flag: "wx", mode: 0o600 });
	const config = {
		version: 1,
		configVersion: CURRENT_CONFIG_VERSION,
		schema: "signet/v1",
		...(options.organization ? { auth: { mode: "team" }, harnesses: [] } : {}),
		capabilities: {
			memory: { enabled: true, autoInject: true, memoryHead: true },
			secrets: { enabled: true },
			identity: { mode: "off" },
		},
		embedding: { provider: "none" },
		memory: {
			database: relative(basePath, workspaceLayout.database),
			dreaming: { enabled: true },
		},
	};
	writeFileSync(join(basePath, "agent.yaml"), formatYaml(config));
	const host = await openOfflineCoreHost(offlineCoreOptions(basePath, "write", "refuse"));
	try {
		await host.initialize(new Date().toISOString());
	} finally {
		await host.close();
	}
	if (protection.state === "snapshot") protection = await refreshSnapshotProtection(basePath, protection);
	printSetupProtectionSummary(protection);
}

export async function runFreshSetup(plan: SetupPlan, context: SetupApplyContext, deps: SetupDeps): Promise<void> {
	const spinner = ora("Setting up Signet...").start();
	let graphiqInstalled = false;

	try {
		if (context.nonInteractive && !context.allowUnprotectedWorkspace && !context.createLocalBackup) {
			await enforceSetupProtection({
				basePath: context.basePath,
				nonInteractive: true,
				allowUnprotectedWorkspace: false,
				createLocalBackup: false,
				assumeOpenClawLinked: plan.configureOpenClawWs && context.openclawConfigCount > 0,
			});
		}

		const templatesDir = deps.getTemplatesDir();
		mkdirSync(context.basePath, { recursive: true });
		const workspaceLayout = createFreshWorkspaceV2(context.basePath);

		const gitignoreSource = join(templatesDir, "gitignore.template");
		if (existsSync(gitignoreSource)) {
			copyFileSync(gitignoreSource, join(context.basePath, ".gitignore"));
		}

		if (plan.gitEnabled && !deps.isGitRepo(context.basePath)) {
			spinner.text = "Initializing git...";
			await deps.gitInit(context.basePath);
		}

		if (plan.gitEnabled && context.existingAgentsDir) {
			spinner.text = "Creating backup commit...";
			const date = new Date().toISOString().split("T")[0];
			await deps.gitAddAndCommit(context.basePath, `${date}_pre-signet-backup`);
		}
		mkdirSync(join(context.basePath, "harnesses"), { recursive: true });

		spinner.text = "Installing memory system...";

		const utilScriptsSource = join(templatesDir, "scripts");
		if (existsSync(utilScriptsSource)) {
			mkdirSync(join(context.basePath, "scripts"), { recursive: true });
			deps.copyDirRecursive(utilScriptsSource, join(context.basePath, "scripts"));
		}

		spinner.text = "Installing built-in skills...";
		deps.syncBuiltinSkills(deps.getSkillsSourceDir(), context.basePath);
		if (plan.gitEnabled) {
			const { initializeSkillsRepository } = await import("../lib/git.js");
			await initializeSkillsRepository(context.basePath);
		}

		if (plan.identityMode === "managed") {
			spinner.text = "Creating agent identity...";
			const agentsTemplate = join(templatesDir, "AGENTS.md.template");
			let agentsMd: string;
			if (existsSync(agentsTemplate)) {
				agentsMd = readFileSync(agentsTemplate, "utf-8").replace(/\{\{AGENT_NAME\}\}/g, plan.agentName);
			} else {
				agentsMd = `# ${plan.agentName}\n\nThis is your agent identity file. Define your agent's personality, capabilities,\nand behaviors here. This file is shared across all your AI tools.\n\n## Personality\n\n${plan.agentName} is a helpful assistant.\n\n## Instructions\n\n- Be concise and direct\n- Ask clarifying questions when needed\n- Remember user preferences\n`;
			}
			writeFileSync(join(context.basePath, "AGENTS.md"), agentsMd);
		}

		spinner.text = "Writing configuration...";
		const now = new Date().toISOString();
		const packageManager = resolvePrimaryPackageManager({ agentsDir: context.basePath, env: process.env });
		const config: Record<string, unknown> = {
			version: 1,
			configVersion: CURRENT_CONFIG_VERSION,
			schema: "signet/v1",
			capabilities: {
				memory: { enabled: true, autoInject: true, memoryHead: true },
				secrets: { enabled: plan.signetSecretsEnabled },
				identity: { mode: plan.identityMode },
			},
			agent: {
				name: plan.agentName,
				description: plan.agentDescription,
				created: now,
				updated: now,
			},
			network: {
				mode: plan.networkMode,
			},
			harnesses: plan.harnesses,
			install: {
				primary_package_manager: packageManager.family,
				source: packageManager.source,
			},
			memory: {
				database: relative(context.basePath, workspaceLayout.database),
				session_budget: plan.memorySessionBudget,
				decay_rate: plan.memoryDecayRate,
			},
			search: {
				top_k: plan.searchTopK,
				min_score: plan.searchMinScore,
				rehearsal_enabled: true,
			},
		};

		if (plan.identityMode === "managed") {
			config.identity = {
				preset: plan.identityPreset,
				startup: {
					load: plan.startupIdentityFiles,
				},
				special: plan.specialIdentityFiles,
			};
		}

		config.embedding =
			plan.embeddingProvider === "none"
				? { provider: "none" }
				: {
						provider: plan.embeddingProvider,
						model: plan.embeddingModel,
						dimensions: plan.embeddingDimensions,
					};

		const memory = readRecord(config.memory);
		memory.pipelineV2 = buildSetupPipeline(plan.extractionProvider, plan.dreamingEnabled === true);
		if (plan.dreamingEnabled) {
			memory.dreaming = { enabled: true };
		}
		config.memory = memory;
		const inference = buildSetupInference(
			plan.extractionProvider,
			plan.extractionModel,
			plan.harnesses,
			context.availableExtractionProviders,
			context.acpxBin,
			plan.extractionEndpoint,
		);
		applySetupInferenceRoute(config, inference);
		if (plan.aggregateRecallProvider) {
			applyAggregateRecallRoute(
				config,
				buildSetupAggregateRecall(
					plan.aggregateRecallProvider,
					plan.aggregateRecallModel ?? "",
					plan.aggregateRecallEndpoint,
					false,
				),
			);
		}

		if (plan.agents && plan.agents.length > 0) {
			config.agents = {
				roster: plan.agents.map((agent) => ({
					name: agent.name,
					memory: buildAgentMemoryConfig(agent.memoryPolicy, agent.memoryGroup),
				})),
			};
		}

		if (plan.daemonUrl) {
			config.daemon = { url: plan.daemonUrl };
		}

		writeFileSync(join(context.basePath, "agent.yaml"), formatYaml(config));
		if (plan.sources && plan.sources.length > 0) {
			for (const src of plan.sources) {
				if (src.type === "obsidian") {
					const result = addObsidianSource({ root: src.path, name: src.name }, context.basePath);
					if (result.ok) {
						console.log(chalk.dim(`  ✓ Obsidian source: ${result.source.name}`));
					} else {
						console.warn(chalk.yellow(`  ⚠ Could not add Obsidian source ${src.path}: ${result.error}`));
					}
				}
			}
		}

		writeSetupCorePluginRegistry(context.basePath, {
			signetSecretsEnabled: plan.signetSecretsEnabled,
			graphiqEnabled: plan.graphiqEnabled,
		});
		if (plan.graphiqEnabled) {
			spinner.stop();
			graphiqInstalled = await installGraphiqPlugin({ agentsDir: context.basePath });
			spinner.start("Continuing Signet setup...");
		} else {
			disableGraphiqState(context.basePath);
		}

		const docFiles = Array.from(
			new Set([
				...plan.startupIdentityFiles.map((entry) => entry.path),
				...plan.specialIdentityFiles.map((entry) => entry.path),
			]),
		).map((name) => ({ name, template: `${name}.template` }));

		for (const doc of docFiles) {
			const templatePath = join(templatesDir, doc.template);
			const destPath = join(context.basePath, doc.name);
			if (existsSync(destPath)) {
				continue;
			}
			if (existsSync(templatePath)) {
				const content = readFileSync(templatePath, "utf-8").replace(/\{\{AGENT_NAME\}\}/g, plan.agentName);
				writeFileSync(destPath, content);
			}
		}

		spinner.text = "Initializing database...";
		const host = await openOfflineCoreHost(offlineCoreOptions(context.basePath, "write", "refuse"));
		try {
			await host.initialize(new Date().toISOString());
		} finally {
			await host.close();
		}

		let protection = await withSetupPrompt(spinner, () =>
			enforceSetupProtection({
				basePath: context.basePath,
				nonInteractive: context.nonInteractive,
				allowUnprotectedWorkspace: context.allowUnprotectedWorkspace,
				createLocalBackup: context.createLocalBackup,
				assumeOpenClawLinked: plan.configureOpenClawWs && context.openclawConfigCount > 0,
			}),
		);

		spinner.text = "Configuring harness hooks...";
		const configuredHarnesses: string[] = [];
		const failedHarnesses: string[] = [];
		for (const harness of plan.harnesses) {
			try {
				await deps.configureHarnessHooks(harness, context.basePath, { openclawRuntimePath: plan.openclawRuntimePath });
				configuredHarnesses.push(harness);
			} catch (err) {
				failedHarnesses.push(harness);
				console.warn(`\n  ⚠ Could not configure ${harness}: ${readErr(err)}`);
			}
		}

		if (plan.configureOpenClawWs) {
			spinner.text = "Configuring OpenClaw workspace...";
			const patched = await new OpenClawConnector().configureWorkspace(context.basePath);
			if (patched.length > 0) {
				console.log(chalk.dim(`\n  ✓ OpenClaw workspace set to ${context.basePath}`));
			}
		}

		if (protection.state === "snapshot") {
			spinner.text = "Refreshing workspace snapshot...";
			protection = await refreshSnapshotProtection(context.basePath, protection);
		}

		let committed = false;
		if (plan.gitEnabled) {
			const date = new Date().toISOString().split("T")[0];
			committed = await deps.gitAddAndCommit(context.basePath, `${date}_signet-setup`);
		}

		const remoteDaemon = Boolean(plan.daemonUrl);
		let daemonStarted: boolean;
		if (remoteDaemon) {
			daemonStarted = true;
		} else {
			spinner.text = "Starting daemon...";
			daemonStarted = await deps.startDaemon(context.basePath);
			if (!daemonStarted)
				throw new Error("Could not start Signet. Your workspace was saved; run signet doctor, then retry setup.");
		}

		if (!remoteDaemon && daemonStarted && plan.embeddingProvider === "native") {
			spinner.text = "Warming native embedding model...";
			const nativeResult = await deps.syncNativeEmbeddingModel(context.basePath);
			if (nativeResult.status === "error") {
				console.log(chalk.yellow(`\n  ⚠ Native embedding model warmup failed: ${nativeResult.message}`));
				console.log(chalk.dim("    Embeddings will be unavailable until this is resolved."));
				console.log(chalk.dim("    Run 'signet sync' to retry, or reconfigure with 'signet setup'."));
			}
		}

		spinner.succeed(chalk.green("Signet workspace initialized"));

		console.log();
		console.log(chalk.dim("  Files created:"));
		console.log(chalk.dim(`    ${context.basePath}/`));
		console.log(chalk.dim("    ├── agent.yaml    manifest & config"));
		const reportedDocs = Array.from(
			new Set([
				"AGENTS.md",
				...plan.startupIdentityFiles.map((entry) => entry.path),
				...plan.specialIdentityFiles.map((entry) => entry.path),
			]),
		).filter((name) => existsSync(join(context.basePath, name)));
		for (const name of reportedDocs) {
			const special = plan.specialIdentityFiles.some((entry) => entry.path === name) ? " (special session)" : "";
			console.log(chalk.dim(`    ├── ${name.padEnd(12)}${special}`));
		}
		console.log(chalk.dim("    └── data/         database & durable state"));

		console.log();
		console.log(chalk.dim("  Core plugins:"));
		console.log(
			chalk.dim(
				`    ${plan.signetSecretsEnabled ? "✓" : "○"} Signet Secrets ${plan.signetSecretsEnabled ? "enabled" : "installed but disabled"}`,
			),
		);
		console.log(
			chalk.dim(`    ${graphiqInstalled ? "✓" : "○"} GraphIQ ${graphiqInstalled ? "enabled" : "not installed"}`),
		);

		if (configuredHarnesses.length > 0) {
			console.log();
			console.log(chalk.dim("  Harnesses configured:"));
			for (const harness of configuredHarnesses) {
				console.log(chalk.dim(`    ✓ ${harness}`));
			}
		}

		if (daemonStarted) {
			console.log();
			if (remoteDaemon) {
				console.log(chalk.green(`  Remote daemon configured (not verified): ${plan.daemonUrl}`));
			} else {
				console.log(chalk.green("  ● Daemon running"));
				for (const line of daemonAccessLines(deps.DEFAULT_PORT, plan.networkMode)) {
					console.log(chalk.dim(`    ${line}`));
				}
			}
		}

		console.log();
		if (committed) {
			console.log(chalk.dim("  ✓ Changes committed to git"));
		}

		if (context.openDashboard) {
			const url = `${createDaemonClient(deps.DEFAULT_PORT, context.basePath).url}/#setup/personal`;
			if (!remoteDaemon && isDesktopWorkspacePath(context.basePath)) {
				await openDashboardWithDesktopFallback(url, "setup");
			} else {
				await openUrlWithFallback(url);
			}
		}
		if (failedHarnesses.length)
			throw new Error(
				`Workspace saved, but these agent integrations failed: ${failedHarnesses.join(", ")}. Run signet connect <harness> for each, then signet setup.`,
			);

		console.log();
		printSetupProtectionSummary(protection);
		console.log();
		if (plan.identityMode === "managed") {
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
		throw err;
	}
}
