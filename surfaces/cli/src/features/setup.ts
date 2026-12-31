import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	disableGraphiqState,
	type IdentityMode,
	loadConfiguredHarnesses,
	type ResolvedIdentityMode,
	resolveIdentityModeFromConfig,
} from "@signet/core";
import chalk from "chalk";
import { createDaemonClient } from "../lib/daemon.js";
import { selectWorkspaceDaemon } from "../lib/organization-target.js";
import { openDashboardWithDesktopFallback, openUrlWithFallback } from "../lib/open-url.js";
import { isDesktopWorkspacePath } from "../lib/workspace.js";
import { installGraphiqPlugin } from "./graphiq.js";
import {
	type AdoptAdmission,
	admitSetup,
	type DashboardAdmission,
	type FreshAdmission,
	type InstalledAdmission,
} from "./setup-admission.js";
import { compileSettingsPatch, probeExtractionEnvironment, resolveExtraction } from "./setup-compile.js";
import { openSetupDashboard, startSetupDaemon } from "./setup-dashboard.js";
import { runDashboardSetupBootstrap, runFreshSetup } from "./setup-fresh.js";
import { runExistingSetupWizard } from "./setup-migrate.js";
import { setupOrganizationHost } from "./setup-organization.js";
import { setupPlanJsonSchema } from "./setup-plan.js";
import { resolveCorePlugins, writeSetupCorePluginRegistry } from "./setup-plugins.js";
import { enforceSetupProtection, printSetupProtectionSummary } from "./setup-protection.js";
import { validateOllamaModelNonInteractive } from "./setup-providers.js";
import { readErr, readRecord, readString, writeExistingManifest } from "./setup-shared.js";
import type { SetupDeps, SetupWizardOptions } from "./setup-types.js";
import { promptTelemetryConsent } from "./telemetry-consent.js";

export async function setupWizard(options: SetupWizardOptions, deps: SetupDeps): Promise<void> {
	const setup = admitSetup(options, deps);
	switch (setup.branch) {
		case "schema":
			console.log(JSON.stringify(setupPlanJsonSchema(), null, 2));
			return;
		case "host": {
			const { flags, basePath: path, origin, publicUrl } = setup;
			if (!flags.dryRun) return setupOrganizationHost(setup, deps);
			console.log(JSON.stringify({ host: true, path, origin, publicUrl, mode: "team", dryRun: true }));
			return;
		}
		case "fresh":
			return setup.interactive ? openOnboarding(setup, deps) : applyFresh(setup, deps);
		case "adopt":
			return applyAdopt(setup, deps);
		case "installed":
			return applyInstalled(setup, deps);
		default:
			return openOnboarding(setup, deps);
	}
}

function printInteractiveIntro(basePath: string, deps: SetupDeps): void {
	console.log(deps.signetBanner());
	console.log(chalk.dim(`  Workspace: ${basePath}`));
}

function printHeadlessIntro(basePath: string, path: string | undefined, deps: SetupDeps): void {
	console.log(deps.signetLogo());
	console.log();
	console.log(chalk.dim("  Running in non-interactive mode"));
	if (!path && basePath !== deps.AGENTS_DIR) console.log(chalk.dim(`  Using detected OpenClaw workspace: ${basePath}`));
	console.log();
}

async function applyFresh(setup: FreshAdmission, deps: SetupDeps): Promise<void> {
	const { basePath, existing, flags, fromFlags, interactive } = setup;
	if (flags.dryRun && !fromFlags) {
		console.log(JSON.stringify(setup.plan, null, 2));
		return;
	}
	const environment = await probeExtractionEnvironment(flags.dryRun);
	const plan = fromFlags
		? { ...setup.plan, ...resolveExtraction(flags, setup.plan.harnesses, environment) }
		: setup.plan;
	if (flags.dryRun) {
		console.log(JSON.stringify(plan, null, 2));
		return;
	}
	if (fromFlags && !interactive) printHeadlessIntro(basePath, flags.path, deps);
	if (fromFlags && plan.embeddingProvider === "ollama") {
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
	const context = {
		basePath,
		existingAgentsDir: existing.agentsDir,
		allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
		createLocalBackup: flags.createLocalBackup === true,
		availableExtractionProviders: environment.availableProviders,
		acpxBin: environment.acpxBin,
		openDashboard: flags.openDashboard === true && (!interactive || flags.remoteUrl !== undefined),
	};
	await runFreshSetup(plan, context, deps);
}

async function applyInstalled(setup: InstalledAdmission, deps: SetupDeps): Promise<void> {
	const { basePath, config, flags } = setup;
	printHeadlessIntro(basePath, flags.path, deps);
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
	const patch = compileSettingsPatch(config, { ...flags, harnesses: undefined });
	writeExistingManifest(basePath, config, { ...config, ...patch });
	if (flags.identityMode) scaffoldIdentityIfNeeded(basePath, flags.identityMode, previousMode);

	if (flags.signetSecretsEnabled !== undefined || flags.graphiqEnabled !== undefined)
		writeSetupCorePluginRegistry(basePath, resolveCorePlugins(basePath, flags));
	if (flags.graphiqEnabled) await installGraphiqPlugin({ agentsDir: basePath });
	else if (flags.graphiqEnabled === false) disableGraphiqState(basePath);

	if (flags.identityMode === "off" && previousMode === "managed") {
		for (const harness of new Set([...(await deps.connectedHarnesses()), ...loadConfiguredHarnesses(basePath)])) {
			try {
				await deps.configureHarnessHooks(harness, basePath);
			} catch {}
		}
	}
	const connected: string[] = [];
	for (const harness of flags.harnesses ?? []) {
		try {
			await deps.configureHarnessHooks(harness, basePath);
			connected.push(harness);
		} catch (error) {
			console.warn(chalk.yellow(`  ⚠ Could not configure ${harness}: ${readErr(error)}`));
		}
	}

	const remoteUrl = readString(readRecord(config.daemon).url);
	if (!remoteUrl) {
		await startSetupDaemon(basePath, connected, deps);
		console.log(chalk.green("  ● Daemon running"));
	}
	if (flags.openDashboard) await openSetupDashboard(basePath, remoteUrl, "dashboard");
	printSetupProtectionSummary(protection);
}

async function applyAdopt(setup: AdoptAdmission, deps: SetupDeps): Promise<void> {
	const { basePath, existing, flags, interactive } = setup;
	if (interactive) {
		printInteractiveIntro(basePath, deps);
		await runExistingSetupWizard(setup, deps);
		return promptTelemetryConsent(basePath);
	}
	printHeadlessIntro(basePath, flags.path, deps);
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
	console.log(chalk.dim("    5. Keep your identity files unchanged (an existing agent.yaml is updated)"));
	console.log();
	await runExistingSetupWizard(setup, deps);
}

async function openOnboarding(setup: FreshAdmission | DashboardAdmission, deps: SetupDeps): Promise<void> {
	const { basePath, branch, flags } = setup;
	printInteractiveIntro(basePath, deps);
	if (branch !== "reopen" && !flags.remoteUrl) await refuseForeignDaemon(basePath);
	if (branch === "fresh") await applyFresh(setup, deps);
	if (branch === "dashboard")
		await runDashboardSetupBootstrap(
			basePath,
			{
				allowUnprotectedWorkspace: flags.allowUnprotectedWorkspace === true,
				createLocalBackup: flags.createLocalBackup === true,
			},
			deps,
		);
	if (flags.remoteUrl) return promptTelemetryConsent(basePath);

	const client = createDaemonClient(await selectWorkspaceDaemon(basePath));
	if (client.localWorkspace && branch !== "fresh" && !(await deps.startDaemon(basePath))) {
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

async function refuseForeignDaemon(basePath: string): Promise<void> {
	const client = createDaemonClient(await selectWorkspaceDaemon(basePath));
	if (!client.localWorkspace) return;
	const status = await client.fetchDaemonResult<{ agentsDir: string }>("/api/status", { timeout: 1_000 });
	if (status.ok && status.data.agentsDir !== basePath)
		throw new Error(
			"Another workspace is running at this address. Stop it or select its workspace before continuing setup.",
		);
	if (!status.ok && status.reason !== "offline")
		throw new Error(
			`Could not verify the local Signet workspace (${status.error ?? status.reason}). Refusing to initialize another workspace on the same address.`,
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
