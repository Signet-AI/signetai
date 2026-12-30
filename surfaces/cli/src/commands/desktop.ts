import { confirm, isPromptCanceled } from "../lib/prompts.js";
import chalk from "chalk";
import type { Command } from "commander";
import { DESKTOP_MINIMUM_BUN_VERSION, prepareDesktopBun } from "../features/desktop-bun.js";
import type { DesktopBuildResult, DesktopInstallResult } from "../features/desktop.js";

interface DesktopDeps {
	readonly buildDesktopFromSource: (options?: { readonly repo?: string }) => DesktopBuildResult;
	readonly installDesktopFromSource: (options?: {
		readonly repo?: string;
		readonly skipBuild?: boolean;
	}) => DesktopInstallResult;
}

export function registerDesktopCommands(program: Command, deps: DesktopDeps): void {
	const desktop = program.command("desktop").description("Build and install the Signet Electron desktop app");

	desktop
		.command("build")
		.description("Build the Signet Electron desktop app from a source checkout")
		.option(
			"--repo <path>",
			"Signet source checkout path (defaults to SIGNET_SOURCE_DIR, <configured workspace>/signetai, or cwd)",
		)
		.action(async (options: { readonly repo?: string }) => {
			try {
				await checkBun();
				console.log(chalk.cyan("Building Signet desktop from source..."));
				const result = deps.buildDesktopFromSource({ repo: options.repo });
				console.log(chalk.green("✓ Signet desktop build complete"));
				console.log(chalk.dim(`  Source:   ${result.repo}`));
				console.log(chalk.dim(`  Artifacts: ${result.releaseDir}`));
				printLocalChangeStatus(result);
			} catch (err) {
				if (isPromptCanceled(err)) throw err;
				console.error(chalk.red("Signet desktop build failed"));
				console.error(chalk.red(err instanceof Error ? err.message : String(err)));
				process.exit(1);
			}
		});

	desktop
		.command("install")
		.description("Build and install the Signet Electron desktop app")
		.option(
			"--repo <path>",
			"Signet source checkout path (defaults to SIGNET_SOURCE_DIR, <configured workspace>/signetai, or cwd)",
		)
		.option("--skip-build", "Install the newest existing desktop artifact without rebuilding")
		.action(async (options: { readonly repo?: string; readonly skipBuild?: boolean }) => {
			try {
				if (!options.skipBuild) await checkBun();
				console.log(
					chalk.cyan(
						options.skipBuild ? "Installing Signet desktop artifact..." : "Building and installing Signet desktop...",
					),
				);
				const result = deps.installDesktopFromSource({ repo: options.repo, skipBuild: options.skipBuild });
				console.log(chalk.green("✓ Signet desktop installed"));
				console.log(chalk.dim(`  Source:   ${result.repo}`));
				if ("appImage" in result) {
					console.log(chalk.dim(`  AppImage: ${result.appImage}`));
					console.log(chalk.dim(`  Launcher: ${result.binary}`));
					console.log(chalk.dim(`  Desktop:  ${result.desktopEntry}`));
					console.log(chalk.dim(`  Workspace: ${result.workspace}`));
					console.log(chalk.cyan("\n  Run: signet-desktop"));
				} else if ("appBundle" in result) {
					console.log(chalk.dim(`  App:      ${result.appBundle}`));
					console.log(chalk.dim(`  Workspace: ${result.workspace}`));
					console.log(chalk.cyan("\n  Run: open Signet.app (or launch from ~/Applications)"));
				} else {
					console.log(chalk.dim(`  App:      ${result.appDir}`));
					console.log(chalk.dim(`  Executable: ${result.executable}`));
					if (result.retiredLegacyAppDir) {
						console.log(chalk.dim(`  Previous Signet app retired: ${result.retiredLegacyAppDir}`));
					}
					if (result.startMenuShortcut) console.log(chalk.dim(`  Start Menu: ${result.startMenuShortcut}`));
					console.log(chalk.dim(`  Workspace: ${result.workspace}`));
					console.log(chalk.cyan("\n  Run: launch Signet from the Start Menu or the executable above"));
				}
				printLocalChangeStatus(result);
			} catch (err) {
				if (isPromptCanceled(err)) throw err;
				console.error(chalk.red("Signet desktop install failed"));
				console.error(chalk.red(err instanceof Error ? err.message : String(err)));
				process.exit(1);
			}
		});
}

async function checkBun(): Promise<void> {
	await prepareDesktopBun({
		confirmUpgrade: async (message, version) => {
			if (!process.stdin.isTTY || !process.stdout.isTTY) {
				throw new Error(
					`Signet desktop requires Bun ${DESKTOP_MINIMUM_BUN_VERSION} or newer; found ${version || "an unknown version"}. Upgrade Bun manually before retrying in a non-interactive terminal.`,
				);
			}
			return confirm({ message, default: false });
		},
	});
}

function printLocalChangeStatus(result: DesktopBuildResult): void {
	if (result.localChanges === "generated-only") {
		console.log(chalk.dim("  Generated build artifacts were left in place during source sync."));
		return;
	}
	if (result.localChanges === "left-in-place") {
		console.log(chalk.yellow("  Local source changes were left in place during source sync."));
		return;
	}
	if (result.localChanges !== "stashed" || !result.stashRef) return;

	console.log(chalk.yellow(`  Local source changes were preserved in stash ${result.stashRef}.`));
	console.log(chalk.dim(`  Restore: git -C "${result.repo}" stash apply ${result.stashRef}`));
}
