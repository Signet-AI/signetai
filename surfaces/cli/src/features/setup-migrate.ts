import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { confirm, isPromptCanceled } from "../lib/prompts.js";
import {
	IDENTITY_PRESETS,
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
import { offlineCoreOptions, openOfflineCoreHost } from "../lib/offline-core.js";
import type { ImportResult } from "../lib/import-log.js";
import { readNetworkMode } from "@signet/core";
import chalk from "chalk";
import { daemonAccessLines } from "../lib/network.js";
import { selectWorkspaceDaemon } from "../lib/organization-target.js";

import type { AdoptAdmission } from "./setup-admission.js";
import { installGraphiqPlugin } from "./graphiq.js";
import { identitySection, probeExtractionEnvironment, resolveExtraction } from "./setup-compile.js";
import { openSetupDashboard, startSetupDaemon } from "./setup-dashboard.js";
import { ensureGitRepo } from "./setup-fresh.js";
import { buildSetupInference, buildSetupPipeline } from "./setup-pipeline.js";
import { resolveCorePlugins, writeSetupCorePluginRegistry } from "./setup-plugins.js";
import {
	askSetupProtection,
	enforceSetupProtection,
	printSetupProtectionSummary,
	refreshSnapshotProtection,
} from "./setup-protection.js";
import {
	SETUP_HARNESS_CHOICES,
	formatDetectionSummary,
	readErr,
	readHarnesses,
	readRecord,
	readString,
	writeExistingManifest,
} from "./setup-shared.js";
import { setupSpinner, withSetupPrompt } from "./setup-terminal.js";
import { installGitignore } from "./sync.js";
import type { SetupDeps } from "./setup-types.js";

export async function runExistingSetupWizard(setup: AdoptAdmission, deps: SetupDeps): Promise<void> {
	const { basePath, existing: detection, flags, interactive, config: existing, patch } = setup;
	const settings: Record<string, unknown> = { ...existing, ...patch };
	const identityMode = resolveIdentityModeFromConfig(settings);
	const detectedHarnesses = await deps.detectedHarnesses();
	const configuredHarnesses = readHarnesses(settings.harnesses);
	const harnesses = flags.harnesses ?? [
		...new Set([...detectedHarnesses, ...SETUP_HARNESS_CHOICES.filter((id) => configuredHarnesses.includes(id))]),
	];
	const setsExtraction = flags.extractionProvider !== undefined || (!interactive && !detection.agentYaml);
	const environment = setsExtraction ? await probeExtractionEnvironment() : undefined;
	const extraction = environment && resolveExtraction(flags, harnesses, environment);
	const inference =
		extraction &&
		buildSetupInference(
			extraction.extractionProvider,
			extraction.extractionModel,
			harnesses,
			environment.availableProviders,
			environment.acpxBin,
			extraction.extractionEndpoint,
		);
	const remoteUrl = readString(readRecord(settings.daemon).url);
	const givenCapabilities = readRecord(settings.capabilities);
	const configuredSecrets = readRecord(givenCapabilities.secrets).enabled;
	const { signetSecretsEnabled, graphiqEnabled } = resolveCorePlugins(basePath, {
		signetSecretsEnabled: typeof configuredSecrets === "boolean" ? configuredSecrets : undefined,
		graphiqEnabled: flags.graphiqEnabled,
	});
	const capabilities = {
		...givenCapabilities,
		memory: { enabled: true, autoInject: true, memoryHead: true, ...readRecord(givenCapabilities.memory) },
		secrets: { ...readRecord(givenCapabilities.secrets), enabled: signetSecretsEnabled },
		identity: { ...readRecord(givenCapabilities.identity), mode: identityMode },
	};

	console.log(formatDetectionSummary(detection, detectedHarnesses));
	console.log();
	const choice = await askSetupProtection(basePath, interactive);
	const spinner = setupSpinner("Setting up Signet for existing workspace...");
	let graphiqInstalled = false;

	try {
		const templatesDir = deps.getTemplatesDir();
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
		let agentName = readString(settings.name) ?? readString(readRecord(settings.agent).name);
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
		const config: Record<string, unknown> = detection.agentYaml
			? {
					...settings,
					search: { rehearsal_enabled: true, ...readRecord(settings.search) },
					capabilities,
				}
			: {
					version: 1,
					configVersion: CURRENT_CONFIG_VERSION,
					schema: "signet/v1",
					network: { mode: "localhost" },
					harnesses,
					install: { primary_package_manager: packageManager.family, source: packageManager.source },
					search: { top_k: 20, min_score: 0.3, rehearsal_enabled: true },
					...(identityMode === "managed" ? { identity: identitySection("openclaw") } : {}),
					...settings,
					capabilities,
					...(inference ? { inference } : {}),
					agent: {
						name: agentName,
						description: "Personal AI assistant",
						created: now,
						updated: now,
						...readRecord(settings.agent),
					},
					memory: {
						database: relative(basePath, resolveWorkspaceLayout(basePath).database),
						session_budget: 2000,
						decay_rate: 0.95,
						...(extraction ? { pipelineV2: buildSetupPipeline(extraction.extractionProvider) } : {}),
						...readRecord(settings.memory),
					},
				};
		if (detection.agentYaml) writeExistingManifest(basePath, existing, config);
		else writeFileSync(join(basePath, "agent.yaml"), formatYaml(config));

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
				nonInteractive: !interactive,
				allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
				createLocalBackup: flags.createLocalBackup === true,
				choice,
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

		if (!remoteUrl) {
			spinner.text = "Starting daemon...";
			await startSetupDaemon(basePath, connectedHarnesses, deps);
		}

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

		console.log();
		if (remoteUrl) {
			console.log(chalk.green(`  Remote daemon configured (not verified): ${remoteUrl}`));
		} else {
			console.log(chalk.green("  ● Daemon running"));
			const { target } = await selectWorkspaceDaemon(basePath);
			for (const line of daemonAccessLines(target.url, readNetworkMode(config))) {
				console.log(chalk.dim(`    ${line}`));
			}
		}

		if (committed) {
			console.log(chalk.dim("  ✓ Changes committed to git"));
		}

		console.log();
		printSetupProtectionSummary(protection);
		console.log();
		const shouldOpenDashboard = interactive
			? await confirm({ message: "Open the dashboard?", default: true }).catch((error: unknown) => {
					if (!isPromptCanceled(error)) throw error;
					console.log(chalk.dim("  Setup is complete. The dashboard was not opened."));
					return false;
				})
			: flags.openDashboard === true;
		if (shouldOpenDashboard) await openSetupDashboard(basePath, remoteUrl, interactive ? "setup" : "dashboard");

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
		if (isPromptCanceled(err)) throw err;
		spinner.fail(chalk.red("Setup failed"));
		console.error(err);
		process.exit(1);
	}
}
